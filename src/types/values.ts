// Values in ROW, ALTROW and PARAMS tokens (docs/protocol/02-datatypes.md
// §2.2, §3). Framing and decoding are separate steps: the framing knows
// where every datatype's value starts and ends, so a token never desyncs,
// and a per-datatype decoder turns the data into a JS value (02 §4). The
// decoders are keyed on the datatype, never the usertype (02 §0.2). The
// core types have one (M3.2); the rest (unsigned integers, DATE/TIME,
// BIGDATETIME/BIGTIME, unichar, the LOB types) follow in M4.1, and until
// then their values come back as the raw data bytes.

import { AseError } from '../errors.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';
import type { ParseContext } from '../protocol/tokens/token-stream-parser.ts';
import { DataType, dataTypeName, FIXED_LENGTHS, layoutOf, type TypeInfo } from './datatypes.ts';
import { readDateTime, readDateTimeN, readShortDate } from './datetime.ts';
import { readFlt4, readFlt8, readFltN } from './float.ts';
import { readBit, readInt1, readInt2, readInt4, readInt8, readIntN } from './integer.ts';
import { readMoney, readMoneyN, readShortMoney } from './money.ts';
import { readNumeric } from './numeric.ts';

/**
 * A decoded value: `number` for the integers up to 32 bits and the floats,
 * `bigint` for 64-bit integers, an exact decimal `string` for numeric,
 * decimal and money, `string` for character data, `boolean` for bit,
 * `Date` (the wall-clock time as UTC) for datetime and smalldatetime, and
 * `Buffer` for binary data and the types without a decoder yet.
 */
export type Value = null | boolean | number | bigint | string | Date | Buffer;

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

/** Character data, in the session charset (02 §3.9). */
const text: ValueDecoder = (reader, length, _format, ctx) => ctx.decodeText(reader.view(length));

/**
 * Binary data (02 §3.10). LONGBINARY with usertype 34 or 35 is UTF-16
 * unichar/univarchar (02 §3.11), which M4.1 decodes; until then it stays
 * bytes too.
 */
const binary: ValueDecoder = (reader, length) => reader.bytes(length);

const DECODERS: ReadonlyMap<number, ValueDecoder> = new Map<number, ValueDecoder>([
  [DataType.INT1, readInt1],
  [DataType.INT2, readInt2],
  [DataType.INT4, readInt4],
  [DataType.INT8, readInt8],
  [DataType.INTN, readIntN],
  [DataType.FLT4, readFlt4],
  [DataType.FLT8, readFlt8],
  [DataType.FLTN, readFltN],
  [DataType.BIT, readBit],
  [DataType.MONEY, readMoney],
  [DataType.SHORTMONEY, readShortMoney],
  [DataType.MONEYN, readMoneyN],
  [DataType.DATETIME, readDateTime],
  [DataType.SHORTDATE, readShortDate],
  [DataType.DATETIMN, readDateTimeN],
  [DataType.NUMN, (reader, length, format) => readNumeric(reader, length, format.scale ?? 0)],
  [DataType.DECN, (reader, length, format) => readNumeric(reader, length, format.scale ?? 0)],
  [DataType.CHAR, text],
  [DataType.VARCHAR, text],
  [DataType.LONGCHAR, text],
  [DataType.BINARY, binary],
  [DataType.VARBINARY, binary],
  [DataType.LONGBINARY, binary],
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
