// TDS_LANGUAGE (0x21): SQL text for the server to run
// (docs/protocol/03 §2.1). Sent as a NORMAL (0x0F) message.

import type { ByteOrder } from '../bytes/byte-reader.ts';
import { ByteWriter } from '../bytes/byte-writer.ts';
import { TokenCode } from '../tokens/index.ts';

/** LANGUAGE status bits (03 §2.1). */
export const LanguageStatus = {
  /** PARAMFMT (or PARAMFMT2) and PARAMS follow in the same message. */
  PARAMS: 0x01,
  /** Several PARAMS rows follow; the text runs once per row. Needs request capability 99. */
  BATCH_PARAMS: 0x04,
} as const;

/**
 * The LANGUAGE token: `21`, a u32 length in the session byte order
 * counting the status byte and the text, the status, then the text, already
 * encoded in the session charset. The text may hold any number of
 * statements; there is no `go` at the protocol level.
 */
export function encodeLanguage(text: Uint8Array, byteOrder: ByteOrder = 'le', status = 0): Buffer {
  return new ByteWriter(byteOrder, 6 + text.length)
    .u8(TokenCode.LANGUAGE)
    .u32(1 + text.length)
    .u8(status)
    .bytes(text)
    .toBuffer();
}
