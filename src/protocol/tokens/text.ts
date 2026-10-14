// Length-prefixed strings, as tokens carry their names and messages.

import type { ByteReader } from '../bytes/byte-reader.ts';
import type { ParseContext } from './token-stream-parser.ts';

/** A string after a u8 length, in the session charset. */
export function readText8(reader: ByteReader, ctx: ParseContext): string {
  return ctx.decodeText(reader.view(reader.u8()));
}

/** A string after a u16 length (session byte order), in the session charset. */
export function readText16(reader: ByteReader, ctx: ParseContext): string {
  return ctx.decodeText(reader.view(reader.u16()));
}
