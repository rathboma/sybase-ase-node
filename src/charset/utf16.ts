// UTF-16, as unichar, univarchar and unitext travel whatever the session
// charset (docs/protocol/02-datatypes.md §3.11-3.12): in the session byte
// order, not always little-endian (LIVE under LE and BE logins), with
// surrogate pairs for characters beyond the BMP.

import { AseError } from '../errors.ts';
import type { ByteOrder } from '../protocol/bytes/byte-reader.ts';

/**
 * The string of UTF-16 code units in `order`. A lone surrogate stays as it
 * is, where `TextDecoder` would replace it with U+FFFD. ASE refuses to make
 * one (LIVE), so that's only defensive. An odd byte count is `EPROTOCOL`,
 * fatal to the connection: half a code unit is no text, and ASE cuts and
 * pads to whole code units (unichar, univarchar and unitext, under
 * `textsize` too: LIVE, #94), so one means the stream is being misread,
 * not a value to repair by dropping a byte.
 */
export function decodeUtf16(bytes: Buffer, order: ByteOrder): string {
  if (bytes.length % 2 !== 0) {
    throw new AseError('EPROTOCOL', `UTF-16 data can't be ${bytes.length} bytes long`);
  }
  if (order === 'le') return bytes.toString('utf16le');
  // A copy, as the bytes may be a view of a received packet.
  return Buffer.from(bytes).swap16().toString('utf16le');
}

/**
 * `text` as UTF-16 code units in `order`, surrogate pairs as they are. A
 * lone surrogate is `ECHARSET`, as in utf8: it's no character, and ASE
 * refuses to make one (LIVE).
 */
export function encodeUtf16(text: string, order: ByteOrder): Buffer {
  if (!text.isWellFormed()) {
    const at = text.search(/\p{Surrogate}/u);
    const code = text.charCodeAt(at).toString(16).toUpperCase();
    throw new AseError('ECHARSET', `U+${code}, a lone surrogate, can't be sent as UTF-16`);
  }
  const bytes = Buffer.from(text, 'utf16le');
  return order === 'le' ? bytes : bytes.swap16();
}
