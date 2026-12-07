// The session character set: how the text in tokens and requests is
// encoded (docs/protocol/01 §6.3, 02 §5). The login asks for utf8 unless
// the `charset` option says otherwise; ASE converts to it from any server
// charset (D3). A server that refuses the client charset leaves the
// session in its own. Built in: utf8, iso_1, ascii_8, ascii_7, and every
// other single-byte charset from ASE's own tables (./single-byte.ts); the
// multi-byte ones need iconv-lite (./iconv-lite.ts) or the `codec` hook
// (D13, D34). unichar, univarchar and unitext are UTF-16 whatever the
// charset (./utf16.ts).

import { AseError } from '../errors.ts';
import { errorMessage } from '../util.ts';
import { unrepresentable } from './errors.ts';
import { ICONV_LITE_ENCODINGS, ICONV_LITE_MISMATCHES } from './iconv-lite.ts';
import { tableCharset } from './single-byte.ts';

/**
 * Converts text to and from one character set: what the `codec` connect
 * option returns. `encode` should throw for text the charset can't hold;
 * text whose bytes don't decode back to it fails with `ECHARSET` either
 * way. `decode` should put U+FFFD for bytes it can't read: if it throws,
 * the response can't be read on, and the connection closes with
 * `ECHARSET`. It may get a view of a received packet: copy the bytes to
 * keep them.
 */
export interface CharsetCodec {
  encode(text: string): Uint8Array;
  decode(bytes: Uint8Array): string;
}

/**
 * The codec for the charset with this ASE name (lowercase: `cp850`,
 * `iso_1`...), or `undefined` (or `null`) to leave it to the driver.
 */
export type CodecHook = (charset: string) => CharsetCodec | null | undefined;

/** A charset the session can read and write. */
export interface Charset {
  /** The ASE name, as ENVCHANGE reports it. */
  readonly name: string;
  /** Throws `ECHARSET` for text the charset can't hold. */
  encode(text: string): Buffer;
  decode(bytes: Buffer): string;
}

/** UTF-8. A lone surrogate is `ECHARSET`, where Node would send U+FFFD. */
const UTF8: Charset = Object.freeze({
  name: 'utf8',
  encode(text: string): Buffer {
    if (!text.isWellFormed()) throw unrepresentable('utf8', loneSurrogate(text));
    return Buffer.from(text, 'utf8');
  },
  decode: (bytes: Buffer) => bytes.toString('utf8'),
});

/**
 * A charset whose bytes are the code points up to `max`, read as Latin-1:
 * iso_1 is ISO 8859-1 exactly (`latin1` in Node, not `TextDecoder`'s
 * windows-1252, ecosystem.md §5.7; identical to ASE's table, LIVE), and
 * ascii_8 passes every byte (02 §5.4). ascii_7 holds ASCII; a byte above
 * 0x7F, which ASE wouldn't send it, reads as Latin-1 rather than vanishing.
 */
function latin1Charset(name: string, max: number): Charset {
  const outside = new RegExp(`[^\\0-\\u{${max.toString(16)}}]`, 'u');
  return Object.freeze({
    name,
    encode(text: string): Buffer {
      const found = outside.exec(text);
      if (found !== null) throw unrepresentable(name, found[0]);
      return Buffer.from(text, 'latin1');
    },
    decode: (bytes: Buffer) => bytes.toString('latin1'),
  });
}

const BUILT_IN = new Map<string, Charset>(
  [
    UTF8,
    latin1Charset('iso_1', 0xff),
    latin1Charset('ascii_8', 0xff),
    latin1Charset('ascii_7', 0x7f),
  ].map((charset) => [charset.name, charset]),
);

/** The charset the login asks for unless told otherwise (D3). */
export const DEFAULT_CHARSET: Charset = UTF8;

/**
 * The built-in charset with this ASE name, whatever its case: utf8,
 * iso_1, ascii_8, ascii_7 or one of ASE's single-byte tables. `undefined`
 * for any other.
 */
export function builtInCharset(name: string): Charset | undefined {
  const key = name.toLowerCase();
  let charset = BUILT_IN.get(key);
  if (charset === undefined) {
    charset = tableCharset(key);
    if (charset !== undefined) BUILT_IN.set(key, charset);
  }
  return charset;
}

/** Where codecs for the charsets that aren't built in come from. */
export interface CodecSources {
  /** The `codec` option, asked first. */
  readonly hook?: CodecHook | undefined;
  /**
   * iconv-lite's codecs for the ASE names it covers (./iconv-lite.ts),
   * asked last: a function, as iconv-lite is loaded only when a charset
   * needs it. Returns `undefined` when it isn't installed.
   */
  readonly iconvLite?: (() => CodecHook | undefined) | undefined;
}

/**
 * The charset with this ASE name: the hook's codec, else a built-in one,
 * else iconv-lite's. Throws `ECHARSET` when there is none, saying what
 * would provide it, and for a hook that throws or returns no codec.
 */
export function resolveCharset(name: string, sources: CodecSources = {}): Charset {
  const key = name.toLowerCase();
  const { hook } = sources;
  if (hook !== undefined) {
    let custom: unknown;
    try {
      custom = hook(key);
    } catch (error) {
      throw failed(key, 'the codec option', error);
    }
    if (custom !== undefined && custom !== null) {
      if (!isCodec(custom)) {
        throw new AseError(
          'ECHARSET',
          `the codec option returned no { encode, decode } functions for ${key}`,
        );
      }
      return codecCharset(key, custom);
    }
  }
  const builtIn = builtInCharset(key);
  if (builtIn !== undefined) return builtIn;
  if (ICONV_LITE_ENCODINGS.has(key)) {
    const codec = sources.iconvLite?.()?.(key);
    if (codec) return codecCharset(key, codec);
    throw new AseError(
      'ECHARSET',
      `the charset ${key} needs the optional package iconv-lite, which isn't installed: npm install iconv-lite, or pass a codec for ${key} with the codec option`,
    );
  }
  const mismatch = ICONV_LITE_MISMATCHES.get(key);
  throw new AseError(
    'ECHARSET',
    `the driver has no codec for the charset ${key}${mismatch === undefined ? '' : ` (${mismatch})`}: pass one with the codec option`,
  );
}

/**
 * A {@link Charset} from a codec that isn't built in. Encoding checks that
 * the bytes decode back to the text, as iconv-lite puts `?` for what a
 * charset can't hold. Whatever a codec throws becomes `ECHARSET`.
 */
export function codecCharset(name: string, codec: CharsetCodec): Charset {
  const decode = (bytes: Uint8Array): string => {
    let text: unknown;
    try {
      text = codec.decode(bytes);
    } catch (error) {
      throw failed(name, 'its codec, decoding', error);
    }
    if (typeof text !== 'string') throw failed(name, 'its codec, decoding', 'no string came back');
    return text;
  };
  return Object.freeze({
    name,
    encode(text: string): Buffer {
      let bytes: unknown;
      try {
        bytes = codec.encode(text);
      } catch (error) {
        // The driver's own codecs say which character it was.
        if (error instanceof AseError && error.code === 'ECHARSET') throw error;
        throw failed(name, 'its codec, encoding', error);
      }
      if (!(bytes instanceof Uint8Array)) {
        throw failed(name, 'its codec, encoding', 'no bytes came back');
      }
      if (decode(bytes) !== text) throw unrepresentable(name, firstLost(text, codec));
      return Buffer.isBuffer(bytes)
        ? bytes
        : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
    },
    decode,
  });
}

function failed(charset: string, where: string, error: unknown): AseError {
  const reason = errorMessage(error);
  return new AseError('ECHARSET', `the charset ${charset} failed in ${where}: ${reason}`, {
    cause: error,
  });
}

function isCodec(value: unknown): value is CharsetCodec {
  const codec = value as Partial<CharsetCodec>;
  return typeof codec.encode === 'function' && typeof codec.decode === 'function';
}

/** The first character of `text` that doesn't survive `codec` on its own, if one doesn't. */
function firstLost(text: string, codec: CharsetCodec): string | undefined {
  for (const char of text) {
    try {
      if (codec.decode(codec.encode(char)) !== char) return char;
    } catch {
      return char;
    }
  }
  return undefined;
}

/** The first lone surrogate in `text`. */
function loneSurrogate(text: string): string | undefined {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) return char;
  }
  return undefined;
}
