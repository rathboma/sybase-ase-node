// Message payloads → tokens (docs/protocol/03 §1, ARCHITECTURE "Token
// stream parser"). Tokens come out one at a time as their bytes arrive, so a
// response is decoded while the rest of it is still on the wire. A token
// may straddle packets but never messages.

import { AseError, type AseErrorCode } from '../../errors.ts';
import { DEFAULT_TYPE_MAPPING, type TypeMapping } from '../../types/type-options.ts';
import { type ByteOrder, ByteReader, isNeedMoreData } from '../bytes/byte-reader.ts';
import type { AltFormat } from './altfmt.ts';
import { TokenCode, type TokenLength, tokenLength, tokenName } from './index.ts';
import type { ParamFormat } from './paramfmt.ts';
import type { ColumnFormat } from './rowfmt.ts';

/**
 * Session state the decoders need, shared by all of them and owned by the
 * session. Decoders may update it: format tokens set the format that
 * describes the rows or parameters after them (03 §1.4). The negotiated
 * capabilities join it when a decoder needs them.
 */
export interface ParseContext {
  /** The session byte order from the login record. Every length and number in a token uses it. */
  readonly byteOrder: ByteOrder;
  /** Text in the session charset to a string: the client charset the login asked for, or what ENVCHANGE 3 set. */
  decodeText: (bytes: Buffer) => string;
  /**
   * What 64-bit integers, decimals and dates decode to: the request's
   * choices, which the session sets before it sends the request (D33).
   */
  types: TypeMapping;
  /**
   * What the PARAMS tokens after the last PARAMFMT or PARAMFMT2 hold, set
   * by those decoders. `undefined` before the first one.
   */
  paramFormat: readonly ParamFormat[] | undefined;
  /**
   * What the ROW (and KEY) tokens after the last ROWFMT or ROWFMT2 hold,
   * set by those decoders. `undefined` before the first one.
   */
  rowFormat: readonly ColumnFormat[] | undefined;
  /**
   * The COMPUTE formats of the current result set by compute id, set by
   * ALTFMT for the ALTROW tokens after it. A row format starts a new
   * result set and clears them.
   */
  altFormats: Map<number, AltFormat>;
}

/**
 * A context for a session in `byteOrder` with the utf8 charset we ask for
 * at login, decoding values as `types` says.
 */
export function createParseContext(
  byteOrder: ByteOrder = 'le',
  types: TypeMapping = DEFAULT_TYPE_MAPPING,
): ParseContext {
  return {
    byteOrder,
    decodeText: (bytes) => bytes.toString('utf8'),
    types,
    paramFormat: undefined,
    rowFormat: undefined,
    altFormats: new Map(),
  };
}

/**
 * Decodes one token's body, after the parser has read the token byte and,
 * if there is one, the length.
 *
 * For a token with a length (fixed or prefixed), `reader` holds exactly its
 * body: `reader.available()` is what's left of it, reading past the end is
 * `EPROTOCOL`, and whatever is left unread is skipped (a newer server may
 * append fields, 03 §1.2). The whole body is buffered before the decoder
 * runs, so it runs once per token.
 *
 * For a token without a length (ROW, PARAMS, ALTROW, KEY), `reader` is the
 * stream itself, read as the current format describes the body. Part of the
 * body may not have arrived: a read then throws `NEED_MORE_DATA`, and the
 * parser rewinds to the token byte and runs the decoder again after the
 * next push. So such a decoder changes nothing outside the token it returns.
 *
 * Either way the parser owns `mark()`, `reset()`, `commit()` and
 * `compact()`; a decoder doesn't call them. Throw an `AseError` with code
 * `EPROTOCOL` for content that makes no sense. Anything else a decoder
 * throws becomes `EPROTOCOL` too.
 */
export type TokenDecoder<T> = (reader: ByteReader, ctx: ParseContext) => T;

/** A token passed over for want of a decoder. */
export interface SkippedToken {
  readonly code: number;
  readonly name: string;
  /** The body's length: what followed the token byte and any length prefix. */
  readonly length: number;
  /** Where the token byte is in its message. */
  readonly offset: number;
}

export interface TokenStreamParserOptions<T> {
  /**
   * Decoders by token code. A token with a length and no decoder is skipped;
   * one without a length and no decoder is `EPROTOCOL`, as there is no
   * finding where it ends.
   */
  readonly decoders: ReadonlyMap<number, TokenDecoder<T>>;
  /** Handed to every decoder. Its byte order is the parser's. */
  readonly context: ParseContext;
  /** Hears about every skipped token, for the debug hook (M3.4). */
  readonly onSkip?: (token: SkippedToken) => void;
}

/**
 * Turns the payloads of a message's packets into tokens. Push each payload
 * as it arrives, call `next()` until it returns `undefined`, and call
 * `endMessage()` after the payload of the packet with EOM.
 *
 * A byte that isn't a token, a token that can't be skipped, a token whose
 * content runs past its declared length, or a decoder failure throws an
 * `AseError` (code `EPROTOCOL`, unless the decoder threw an `AseError` with
 * another code), and every later call throws it again: there is no finding
 * the next token after a bad one.
 */
export class TokenStreamParser<T extends { readonly type: string }> {
  readonly context: ParseContext;
  private readonly reader: ByteReader;
  /** Holds the body of the token being decoded, for decoders of tokens with a length. */
  private readonly body: ByteReader;
  private readonly decoders: readonly (TokenDecoder<T> | undefined)[];
  private readonly onSkip: ((token: SkippedToken) => void) | undefined;
  /** Bytes of the current message in the tokens returned or skipped so far: where the next token starts. */
  private offset = 0;
  private failure: AseError | undefined;

  constructor(options: TokenStreamParserOptions<T>) {
    const { context } = options;
    this.context = context;
    this.reader = new ByteReader(context.byteOrder);
    this.body = new ByteReader(context.byteOrder);
    this.onSkip = options.onSkip;
    const decoders: (TokenDecoder<T> | undefined)[] = Array.from({ length: 256 }, () => undefined);
    for (const [code, decoder] of options.decoders) {
      if (!(Number.isInteger(code) && tokenLength(code) !== undefined)) {
        throw new RangeError(`no token has code ${code}, so it can't have a decoder`);
      }
      decoders[code] = decoder;
    }
    this.decoders = decoders;
  }

  /** Appends payload bytes. The parser keeps a reference: don't modify the chunk afterwards. */
  push(payload: Buffer): void {
    this.reader.push(payload);
  }

  /** The next complete token, or `undefined` until more bytes arrive. */
  next(): T | undefined {
    if (this.failure !== undefined) throw this.failure;
    const reader = this.reader;
    for (;;) {
      const available = reader.available();
      if (available === 0) return undefined;
      reader.mark();
      const code = reader.u8();
      const length = tokenLength(code);
      if (length === undefined) {
        throw this.fail(`0x${hex(code)} at byte ${this.offset} is not a TDS token`);
      }
      const decode = this.decoders[code];

      let token: T;
      if (code === TokenCode.ALTFMT && decode !== undefined) {
        // ASE counts each operator's datatype length field as one byte in
        // ALTFMT's length, which falls short for a 4-byte one (unichar,
        // univarchar and long varchar, LIVE; 03 §5.3). So the body is read
        // from the stream as its decoder finds it, and the rest of a longer
        // declared length skipped.
        try {
          const declared = reader.u16();
          const start = reader.available();
          token = decode(reader, this.context);
          const used = start - reader.available();
          if (used < declared) reader.skip(declared - used);
        } catch (thrown) {
          if (!isNeedMoreData(thrown)) throw this.decodeFailed(code, thrown);
          reader.reset();
          return undefined;
        }
      } else if (length.kind === 'none') {
        if (decode === undefined) {
          throw this.fail(
            `${tokenName(code)} at byte ${this.offset} has no length and no decoder, so it can't be skipped`,
          );
        }
        try {
          token = decode(reader, this.context);
        } catch (thrown) {
          if (!isNeedMoreData(thrown)) throw this.decodeFailed(code, thrown);
          reader.reset();
          return undefined;
        }
      } else {
        // Wait for the whole body: no decoding a big token again for every packet.
        const size = this.bodyLength(length);
        if (size === undefined) {
          reader.reset();
          return undefined;
        }
        const bytes = reader.view(size);
        if (decode === undefined) {
          const offset = this.offset;
          this.consumed(available);
          this.onSkip?.({ code, name: tokenName(code), length: size, offset });
          continue;
        }
        token = this.decodeBody(code, decode, bytes);
      }
      this.consumed(available);
      return token;
    }
  }

  /**
   * Says the current message has ended: call it after `next()` has drained
   * the payload of the packet with EOM. A token never continues into the
   * next message, so a partial one left over is `EPROTOCOL`. Byte offsets
   * in errors and skip reports count from the start of a message.
   */
  endMessage(): void {
    if (this.failure !== undefined) throw this.failure;
    const reader = this.reader;
    const left = reader.available();
    if (left > 0) {
      // next() left the reader at the token byte.
      reader.mark();
      const code = reader.u8();
      reader.reset();
      throw this.fail(
        `message ended inside the ${tokenName(code)} token at byte ${this.offset}, after ${left} of its bytes`,
      );
    }
    this.offset = 0;
  }

  /**
   * Gives up on the current message: drops what is buffered of it and
   * any failure, so the next message parses from its first byte. For a
   * message that can't be read but whose end is known some other way: a
   * cancelled response (03 §8.1). The format state is kept; the next
   * response brings its own.
   */
  reset(): void {
    for (const reader of [this.reader, this.body]) {
      reader.commit();
      reader.skip(reader.available());
      reader.compact();
    }
    this.offset = 0;
    this.failure = undefined;
  }

  /** The body's length, read from the prefix if there is one, or `undefined` until the whole body is buffered. */
  private bodyLength(length: Exclude<TokenLength, { kind: 'none' }>): number | undefined {
    const reader = this.reader;
    let size: number = length.size;
    if (length.kind === 'prefix') {
      if (reader.available() < size) return undefined;
      size = size === 1 ? reader.u8() : size === 2 ? reader.u16() : reader.u32();
    }
    return reader.available() < size ? undefined : size;
  }

  private decodeBody(code: number, decode: TokenDecoder<T>, bytes: Buffer): T {
    const body = this.body;
    // Drop what's left of the previous body.
    body.commit();
    body.skip(body.available());
    body.compact();
    body.push(bytes);
    try {
      return decode(body, this.context);
    } catch (thrown) {
      if (!isNeedMoreData(thrown)) throw this.decodeFailed(code, thrown);
      throw this.fail(
        `${tokenName(code)} at byte ${this.offset}: its content runs past its ${bytes.length}-byte length`,
      );
    }
  }

  /** Commits the token that started when `available` bytes were buffered. */
  private consumed(available: number): void {
    const reader = this.reader;
    reader.commit();
    reader.compact();
    this.offset += available - reader.available();
  }

  private decodeFailed(code: number, thrown: unknown): AseError {
    const at = `${tokenName(code)} at byte ${this.offset}`;
    if (thrown instanceof AseError)
      return this.fail(`${at}: ${thrown.message}`, thrown.code, thrown);
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    return this.fail(`${at} couldn't be decoded: ${message}`, 'EPROTOCOL', thrown);
  }

  private fail(message: string, code: AseErrorCode = 'EPROTOCOL', cause?: unknown): AseError {
    this.failure = new AseError(code, message, cause === undefined ? undefined : { cause });
    return this.failure;
  }
}

function hex(byte: number): string {
  return byte.toString(16).padStart(2, '0');
}
