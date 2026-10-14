// Building and parsing token streams in tests: hand-made tokens in either
// byte order, and a parse with the driver's decoders over every chunking of
// the input (chunked.ts).

import type { ByteOrder, ByteReader } from '../../src/protocol/bytes/byte-reader.ts';
import { ByteWriter } from '../../src/protocol/bytes/byte-writer.ts';
import { TOKEN_DECODERS, type Token } from '../../src/protocol/tokens/decoders.ts';
import { tokenLength, tokenName } from '../../src/protocol/tokens/index.ts';
import {
  createParseContext,
  type ParseContext,
  type TokenDecoder,
  TokenStreamParser,
} from '../../src/protocol/tokens/token-stream-parser.ts';
import { parseAllSplits } from './chunked.ts';

/**
 * One token as the server would send it: its code, then a length prefix if
 * its class has one (filled in from what `body` writes), then the body.
 */
export function tokenBytes(
  order: ByteOrder,
  code: number,
  body: (w: ByteWriter) => void = () => {},
): Buffer {
  const bodyWriter = new ByteWriter(order);
  body(bodyWriter);
  const bytes = bodyWriter.toBuffer();
  const length = tokenLength(code);
  const w = new ByteWriter(order).u8(code);
  if (length?.kind === 'prefix') {
    if (length.size === 1) w.u8(bytes.length);
    else if (length.size === 2) w.u16(bytes.length);
    else w.u32(bytes.length);
  } else if (length?.kind === 'fixed' && length.size !== bytes.length) {
    throw new Error(`a ${length.size}-byte token can't have a ${bytes.length}-byte body`);
  }
  return Buffer.concat([w.toBuffer(), bytes]);
}

/** Writes a string as a u8 length and its utf8 bytes. */
export function text8(w: ByteWriter, value: string): ByteWriter {
  const bytes = Buffer.from(value, 'utf8');
  return w.u8(bytes.length).bytes(bytes);
}

/** Writes a string as a u16 length and its utf8 bytes. */
export function text16(w: ByteWriter, value: string): ByteWriter {
  const bytes = Buffer.from(value, 'utf8');
  return w.u16(bytes.length).bytes(bytes);
}

/**
 * The decoders, made to fail when one leaves part of a token with a length
 * unread. The parser skips such leftovers on purpose (a newer server may
 * append fields), so on known data a leftover means a misread layout.
 */
export function strictDecoders(
  decoders: ReadonlyMap<number, TokenDecoder<Token>> = TOKEN_DECODERS,
): ReadonlyMap<number, TokenDecoder<Token>> {
  return new Map(
    [...decoders].map(([code, decode]) => [
      code,
      (reader: ByteReader, ctx: ParseContext) => {
        const token = decode(reader, ctx);
        const left = reader.available();
        if (tokenLength(code)?.kind !== 'none' && left !== 0) {
          throw new Error(`${tokenName(code)}'s decoder left ${left} bytes unread`);
        }
        return token;
      },
    ]),
  );
}

/** Parses `chunks` as one message with `decoders`, in a fresh context. */
export function parseMessage(
  chunks: readonly Buffer[],
  order: ByteOrder,
  decoders: ReadonlyMap<number, TokenDecoder<Token>> = strictDecoders(),
): Token[] {
  const parser = new TokenStreamParser({ decoders, context: createParseContext(order) });
  const tokens: Token[] = [];
  for (const chunk of chunks) {
    parser.push(chunk);
    for (let token = parser.next(); token !== undefined; token = parser.next()) tokens.push(token);
  }
  parser.endMessage();
  return tokens;
}

/**
 * Parses `input` as one message with the driver's decoders (strict, as
 * above), whole, split at every byte and in 1-byte chunks. Every run must
 * give the same tokens, or throw the same error.
 */
export function parseTokens(input: Uint8Array, order: ByteOrder): Token[] {
  return parseAllSplits(input, (chunks) => parseMessage(chunks, order));
}
