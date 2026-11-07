// The session character set: how the text in tokens and requests is
// encoded (docs/protocol/01 §6.3, 02 §5). The login asks for utf8 unless
// the `charset` option says otherwise; ASE converts to it from any server
// charset (D3). A server that refuses the client charset leaves the
// session in its own. utf8, iso_1, ascii_8 and ascii_7 are built in; any
// other charset needs the `codec` hook or iconv-lite (./iconv-lite.ts,
// D13, D34). unichar, univarchar and unitext are UTF-16 whatever the
// charset (./utf16.ts).

import { AseError } from '../errors.ts';
import { ICONV_LITE_ENCODINGS, ICONV_LITE_MISMATCHES } from './iconv-lite.ts';

/**
 * Converts text to and from one character set: what the `codec` connect
 * option returns. `encode` should throw for text the charset can't hold;
 * text whose bytes don't decode back to it fails with `ECHARSET` either
 * way, so nothing is sent but what was written. `decode` may get a view
 * of a received packet: copy the bytes to keep them.
 */
export interface CharsetCodec {
  encode(text: string): Uint8Array;
  decode(bytes: Uint8Array): string;
}

/**
 * The codec for the charset with this ASE name (lowercase: `cp850`,
 * `iso_1`...), or `undefined` to leave it to the driver: its built-in
 * codecs (`utf8`, `iso_1`, `ascii_8`, `ascii_7`), then iconv-lite.
 */
export type CodecHook = (charset: string) => CharsetCodec | undefined;

/** A charset the session can read and write. */
export interface Charset {
  /** The ASE name, as ENVCHANGE reports it. */
  readonly name: string;
  /** Throws `ECHARSET` for text the charset can't hold. */
  encode(text: string): Buffer;
  decode(bytes: Buffer): string;
}

const UTF8: Charset = Object.freeze({
  name: 'utf8',
  encode: (text: string) => Buffer.from(text, 'utf8'),
  decode: (bytes: Buffer) => bytes.toString('utf8'),
});

/**
 * A charset whose bytes are the code points up to `max`, read as Latin-1:
 * iso_1 is ISO 8859-1 exactly (`latin1` in Node, not `TextDecoder`'s
 * windows-1252, ecosystem.md §5.7), and ascii_8 passes every byte (02
 * §5.4). ascii_7 holds ASCII; a byte above 0x7F, which ASE wouldn't send
 * it, reads as Latin-1 rather than vanishing.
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

const BUILT_IN: ReadonlyMap<string, Charset> = new Map(
  [
    UTF8,
    latin1Charset('iso_1', 0xff),
    latin1Charset('ascii_8', 0xff),
    latin1Charset('ascii_7', 0x7f),
  ].map((charset) => [charset.name, charset]),
);

/** The charset the login asks for unless told otherwise (D3). */
export const DEFAULT_CHARSET: Charset = UTF8;

/** The built-in charset with this ASE name, whatever its case, or `undefined`. */
export function builtInCharset(name: string): Charset | undefined {
  return BUILT_IN.get(name.toLowerCase());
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
 * would provide it.
 */
export function resolveCharset(name: string, sources: CodecSources = {}): Charset {
  const key = name.toLowerCase();
  const custom = sources.hook?.(key);
  if (custom !== undefined) return codecCharset(key, custom);
  const builtIn = BUILT_IN.get(key);
  if (builtIn !== undefined) return builtIn;
  if (ICONV_LITE_ENCODINGS.has(key)) {
    const codec = sources.iconvLite?.()?.(key);
    if (codec !== undefined) return codecCharset(key, codec);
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
  const failed = (what: string, error: unknown): AseError => {
    const reason = error instanceof Error ? error.message : String(error);
    return new AseError('ECHARSET', `the codec for ${name} failed to ${what}: ${reason}`, {
      cause: error,
    });
  };
  const decode = (bytes: Uint8Array): string => {
    let text: unknown;
    try {
      text = codec.decode(bytes);
    } catch (error) {
      throw failed('decode', error);
    }
    if (typeof text !== 'string') throw failed('decode', 'it returned no string');
    return text;
  };
  return Object.freeze({
    name,
    encode(text: string): Buffer {
      let bytes: unknown;
      try {
        bytes = codec.encode(text);
      } catch (error) {
        throw failed('encode', error);
      }
      if (!(bytes instanceof Uint8Array)) throw failed('encode', 'it returned no bytes');
      if (decode(bytes) !== text) throw unrepresentable(name, firstLost(text, codec));
      return Buffer.isBuffer(bytes)
        ? bytes
        : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
    },
    decode,
  });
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

function unrepresentable(charset: string, char: string | undefined): AseError {
  if (char === undefined) {
    return new AseError('ECHARSET', `the text can't be sent in the session charset ${charset}`);
  }
  const code = char.codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0');
  return new AseError('ECHARSET', `U+${code} can't be sent in the session charset ${charset}`);
}
