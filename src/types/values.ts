// Values in ROW, ALTROW and PARAMS tokens (docs/protocol/02-datatypes.md
// §2.2, §3). Framing and decoding are separate steps: the framing knows
// where every datatype's value starts and ends, so a token never desyncs,
// and a per-datatype decoder turns the data into a JS value. Only what the
// login's password-encryption exchange needs is decoded so far (INT4, INTN
// and LONGBINARY, 01 §7.2); the decoders for the other types follow in M3.2
// and M4.1, and until then their values come back as the raw data bytes.

import { AseError } from '../errors.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';
import type { ParseContext } from '../protocol/tokens/token-stream-parser.ts';
import { DataType, dataTypeName, FIXED_LENGTHS, layoutOf, type TypeInfo } from './datatypes.ts';

/** A decoded value. More JS types join as the codecs for more datatypes arrive. */
export type Value = null | number | bigint | Buffer;

/** What a value decoder needs from its column's or parameter's format. */
export interface ValueFormat extends TypeInfo {
  /** The ROWFMT/PARAMFMT status, for its column-status bit. */
  readonly status: number;
  readonly userType: number;
}

/**
 * Status bit, the same in every format token: a status byte precedes each
 * value (02 §2.5). ASE 16 refuses the capability that turns it on
 * (`TDS_DATA_COLUMNSTATUS`), but other servers may grant it.
 */
export const COLUMN_STATUS = 0x08;

/** The column-status byte's NULL bit: no length and no data follow (02 §2.5). */
const STATUS_NULL = 0x01;

/**
 * Decodes the `length` bytes of one non-NULL value, which the framing has
 * found: the reader is at the first of them, and the decoder reads exactly
 * that many.
 */
type ValueDecoder = (
  reader: ByteReader,
  length: number,
  format: ValueFormat,
  ctx: ParseContext,
) => Value;

const DECODERS: ReadonlyMap<number, ValueDecoder> = new Map<number, ValueDecoder>([
  [DataType.INT4, (reader) => reader.i32()],
  [DataType.INTN, readIntN],
  [DataType.LONGBINARY, (reader, length) => reader.bytes(length)],
]);

/** The data as it was sent, for a datatype without a decoder yet. */
const raw: ValueDecoder = (reader, length) => reader.bytes(length);

/** Text-pointer types: the pointer is `u8` length + bytes, then an 8-byte timestamp (02 §3.12). */
const TEXT_TIMESTAMP_LENGTH = 8;

/** BLOB locators (02 §3.14): blob types 6, 7 and 8 carry one before their chunks. */
const FIRST_LOCATOR_BLOB_TYPE = 6;
const LAST_LOCATOR_BLOB_TYPE = 8;

/** A BLOB chunk length with this bit set has more chunks after it (02 §3.13). */
const BLOB_MORE = 0x8000_0000;

/**
 * Reads one value of a ROW, ALTROW or PARAMS token, as `format` describes
 * it. In every type with a length before the data, a length of 0 means
 * NULL (02 §0.3). A datatype with no known framing is `EPROTOCOL`: there's
 * no finding where its value ends.
 *
 * Until M4.1 decodes them, TEXT, IMAGE, UNITEXT and XML values are their
 * data without the text pointer and timestamp, a BLOB value is its chunks
 * concatenated (NULL when there are none), and a LOB locator is the
 * locator's bytes.
 */
export function readValue(reader: ByteReader, format: ValueFormat, ctx: ParseContext): Value {
  if ((format.status & COLUMN_STATUS) !== 0 && (reader.u8() & STATUS_NULL) !== 0) return null;
  const { dataType } = format;
  const decode = DECODERS.get(dataType) ?? raw;
  let length: number;
  switch (layoutOf(dataType)) {
    case 'fixed': {
      const fixed = FIXED_LENGTHS.get(dataType);
      if (fixed === undefined) throw noFraming(format);
      return decode(reader, fixed, format, ctx);
    }
    case 'length1':
    case 'numeric':
    case 'bigdatetime':
      length = reader.u8();
      break;
    case 'length4':
      length = reader.u32();
      break;
    case 'textptr': {
      const pointer = reader.u8();
      if (pointer === 0) return null;
      reader.skip(pointer + TEXT_TIMESTAMP_LENGTH);
      length = reader.u32();
      break;
    }
    case 'blob':
      return readBlob(reader, format);
    case undefined:
      throw noFraming(format);
  }
  return length === 0 ? null : decode(reader, length, format, ctx);
}

/**
 * BLOB data (02 §3.13-3.14): serialization `u8`, class id (`u16` length),
 * a locator for blob types 6-8 (`i64` LOB length, `u16` length + locator),
 * then chunks, each a `u32` length whose high bit says another chunk
 * follows.
 */
function readBlob(reader: ByteReader, format: ValueFormat): Value {
  reader.skip(1);
  reader.skip(reader.u16());
  const blobType = format.blobType ?? 0;
  let locator: Buffer | undefined;
  if (blobType >= FIRST_LOCATOR_BLOB_TYPE && blobType <= LAST_LOCATOR_BLOB_TYPE) {
    reader.skip(8);
    locator = reader.bytes(reader.u16());
  }
  const chunks: Buffer[] = [];
  for (;;) {
    const header = reader.u32();
    const length = (header & ~BLOB_MORE) >>> 0;
    if (length > 0) chunks.push(reader.bytes(length));
    if ((header & BLOB_MORE) === 0) break;
  }
  if (locator !== undefined) return locator;
  return chunks.length === 0 ? null : Buffer.concat(chunks);
}

function noFraming(format: ValueFormat): AseError {
  return new AseError(
    'EPROTOCOL',
    `no known value layout for datatype ${dataTypeName(format.dataType)} (usertype ${format.userType})`,
  );
}

/** INTN: 1 (unsigned, 02 §3.2), 2, 4 or 8 bytes, whatever the format's length says. */
function readIntN(reader: ByteReader, length: number): Value {
  switch (length) {
    case 1:
      return reader.u8();
    case 2:
      return reader.i16();
    case 4:
      return reader.i32();
    case 8:
      return reader.i64();
    default:
      throw new AseError('EPROTOCOL', `an INTN value can't be ${length} bytes long`);
  }
}
