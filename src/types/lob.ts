// TDS_BLOB (0x24) values (docs/protocol/02-datatypes.md §3.13-3.14): a
// serialization byte, a sub-class id, a locator for blob types 6-8, then
// the data in chunks. The blob type in the format says what the data is:
// text (3: sent in the server's charset, which the server doesn't convert,
// LIVE; received data is decoded in the session's, see readBlob),
// bytes (4), UTF-16 in the session byte order or UTF-8 (5, by
// serialization), a serialized Java object (1, 2).
// ASE sends BLOB columns for Java objects and LOB locators: a selected
// locator variable or expression (`set send_locator on` needs request
// capability 101, which the driver leaves off). Locators stay opaque
// bytes until the locator API (post-1.0).

import { decodeUtf16 } from '../charset/utf16.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';
import type { ByteWriter } from '../protocol/bytes/byte-writer.ts';
import type { ParseContext } from '../protocol/tokens/token-stream-parser.ts';

/** Blob types (02 §3.13). */
export const BlobType = {
  JAVA_CLASS_NAME: 1,
  JAVA_CLASS_ID: 2,
  LONG_CHAR: 3,
  LONG_BINARY: 4,
  UNICHAR: 5,
  TEXT_LOCATOR: 6,
  IMAGE_LOCATOR: 7,
  UNITEXT_LOCATOR: 8,
} as const;

/** Serializations of blob type 5 (02 §3.13): UTF-16 in the session byte order, UTF-8, SCSU. */
const UNICHAR_UTF16 = 0;
const UNICHAR_UTF8 = 1;
/** The serialization of blob types 3 and 4: the data as it is. */
const NATIVE = 0;

/** A chunk length with this bit set has more chunks after it (02 §3.13). */
const BLOB_MORE = 0x8000_0000;

/**
 * How much data each chunk of a BLOB the driver sends carries: even, so a
 * chunk never splits a UTF-16 code unit. Chunk sizes are free (LIVE: 5,
 * 40 000 and 100 000 bytes worked; jConnect sends 1 KiB or 2 KiB).
 */
export const BLOB_CHUNK = 32_768;

/** The LOB length in a locator: an `i64` (02 §3.14). */
const LOCATOR_LOB_LENGTH = 8;

function isLocator(blobType: number): boolean {
  return blobType >= BlobType.TEXT_LOCATOR && blobType <= BlobType.UNITEXT_LOCATOR;
}

/**
 * One BLOB value of blob type `blobType`. No chunks is NULL (LIVE, for
 * parameters). A locator gives the locator's bytes, whatever its chunks
 * hold, and a NULL locator has none (LIVE: a NULL `text_locator` variable
 * has locator length 0). A serialization the driver can't decode (Java,
 * SCSU) gives the data's bytes. Text of blob type 3 is decoded in the
 * session charset; ASE sends none in rows or outputs (LOBs come as TEXT
 * and IMAGE), so whether it would be in the server's, as what it takes
 * is, is unknown (**VERIFY LIVE** if one is ever seen).
 */
export function readBlob(
  reader: ByteReader,
  blobType: number,
  ctx: ParseContext,
): string | Buffer | null {
  const serialization = reader.u8();
  reader.skip(reader.u16());
  let locator: Buffer | undefined;
  if (isLocator(blobType)) {
    reader.skip(LOCATOR_LOB_LENGTH);
    locator = reader.bytes(reader.u16());
  }
  const chunks: Buffer[] = [];
  for (;;) {
    const header = reader.u32();
    const length = (header & ~BLOB_MORE) >>> 0;
    if (length > 0) chunks.push(reader.view(length));
    if ((header & BLOB_MORE) === 0) break;
  }
  if (locator !== undefined) return locator.length === 0 ? null : locator;
  if (chunks.length === 0) return null;
  const data = Buffer.concat(chunks);
  if (blobType === BlobType.LONG_CHAR && serialization === NATIVE) return ctx.decodeText(data);
  if (blobType === BlobType.UNICHAR) {
    if (serialization === UNICHAR_UTF16) return decodeUtf16(data, ctx.byteOrder);
    if (serialization === UNICHAR_UTF8) return data.toString('utf8');
  }
  return data;
}

/**
 * Steps over one BLOB value without decoding it: the framing of
 * {@link readBlob}.
 */
export function skipBlob(reader: ByteReader, blobType: number): void {
  reader.u8(); // serialization
  reader.skip(reader.u16());
  if (isLocator(blobType)) {
    reader.skip(LOCATOR_LOB_LENGTH);
    reader.skip(reader.u16());
  }
  for (;;) {
    const header = reader.u32();
    reader.skip((header & ~BLOB_MORE) >>> 0);
    if ((header & BLOB_MORE) === 0) return;
  }
}

/**
 * Writes one BLOB value of a PARAMS token (02 §3.13): serialization 0 (the
 * data as it is: text in the server's charset, which the server doesn't
 * convert (02 §3.13), bytes, or UTF-16 in the session byte order, by the
 * format's blob type), no sub-class id, then the
 * data in chunks, **each with the high bit set**, and a terminating
 * zero-length chunk: ASE ignores the data of a final chunk without the
 * high bit (LIVE; jConnect sends the same). No chunks is NULL, and there's
 * no empty BLOB.
 */
export function writeBlob(writer: ByteWriter, data: Uint8Array | null): void {
  writer.u8(NATIVE).u16(0);
  if (data !== null) {
    for (let at = 0; at < data.length; at += BLOB_CHUNK) {
      const chunk = data.subarray(at, at + BLOB_CHUNK);
      writer.u32((BLOB_MORE | chunk.length) >>> 0).bytes(chunk);
    }
  }
  writer.u32(0);
}
