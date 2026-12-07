// Character data (docs/protocol/02-datatypes.md §3.9, §3.11-3.12, §3.15):
// CHAR, VARCHAR, LONGCHAR, TEXT, XML, SENSITIVITY and BOUNDARY in the
// session charset; unichar, univarchar (LONGBINARY with usertype 34 or 35)
// and UNITEXT in UTF-16 in the session byte order. A value is returned as
// sent: ASE pads NOT NULL char(n) and unichar(n) with blanks, and its
// empty string is one blank (02 §3.9).

import { decodeUtf16 } from '../charset/utf16.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';
import type { ParseContext } from '../protocol/tokens/token-stream-parser.ts';
import { UserType } from './datatypes.ts';

/** The usertypes of unichar (34) and univarchar (35), and of the user types based on them (02 §2.3). */
const UNICHAR_USER_TYPES: ReadonlySet<number> = new Set([UserType.UNICHAR, UserType.UNIVARCHAR]);

/**
 * Whether a LONGBINARY with this usertype holds UTF-16 text: the one place
 * the usertype decides how a value decodes (02 §0.2, §3.11).
 */
export function isUnichar(userType: number): boolean {
  return UNICHAR_USER_TYPES.has(userType);
}

/** `length` bytes of text in the session charset. */
export function readText(reader: ByteReader, length: number, ctx: ParseContext): string {
  return ctx.decodeText(reader.view(length));
}

/**
 * `length` bytes of UTF-16 in the session byte order. The format's length
 * is no limit: an emoji in a univarchar(1) is 4 bytes under a format
 * length of 2 (02 §0.9, LIVE).
 */
export function readUnicode(reader: ByteReader, length: number, ctx: ParseContext): string {
  return decodeUtf16(reader.view(length), ctx.byteOrder);
}
