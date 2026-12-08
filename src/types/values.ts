// Values in ROW, ALTROW and PARAMS tokens (docs/protocol/02-datatypes.md
// §2.2, §3). Framing and decoding are separate steps: the framing knows
// where every datatype's value starts and ends, so a token never desyncs,
// and a per-datatype decoder turns the data into a JS value (02 §4). The
// decoders are keyed on the datatype, with the usertype only telling
// unichar from binary in a LONGBINARY (02 §0.2). Every datatype ASE sends
// has one; INTERVAL, which no ASE type sends, gives its raw bytes.

import { AseError } from '../errors.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';
import type { ByteWriter } from '../protocol/bytes/byte-writer.ts';
import type { ParseContext } from '../protocol/tokens/token-stream-parser.ts';
import { isUnichar, readText, readUnicode } from './character.ts';
import {
  DataType,
  dataTypeName,
  FIXED_LENGTHS,
  layoutOf,
  type TypeInfo,
  UserType,
} from './datatypes.ts';
import {
  readBigDateTime,
  readBigTime,
  readDate,
  readDateN,
  readDateTime,
  readDateTimeN,
  readShortDate,
  readTime,
  readTimeN,
} from './datetime.ts';
import { readFlt4, readFlt8, readFltN } from './float.ts';
import {
  readBit,
  readInt1,
  readInt2,
  readInt4,
  readInt8,
  readIntN,
  readSInt1,
  readUInt2,
  readUInt4,
  readUInt8,
  readUIntN,
} from './integer.ts';
import { readBlob, skipBlob, writeBlob } from './lob.ts';
import { readMoney, readMoneyN, readShortMoney } from './money.ts';
import { readNumeric } from './numeric.ts';

/**
 * A decoded value: `number` for the integers up to 32 bits and the floats,
 * `bigint` for 64-bit integers, an exact decimal `string` for numeric,
 * decimal and money, `string` for character data (unichar and unitext
 * too), `boolean` for bit, a `string` of the wall-clock time for the date
 * and time types, and `Buffer` for binary data, LOB locators and INTERVAL.
 * `ctx.types` can make 64-bit integers strings or numbers, decimals
 * numbers, and dates `Date`s (D33).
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
const text: ValueDecoder = (reader, length, _format, ctx) => readText(reader, length, ctx);

/** UTF-16 in the session byte order (02 §3.11). */
const unicode: ValueDecoder = (reader, length, _format, ctx) => readUnicode(reader, length, ctx);

/** Binary data (02 §3.10), copied out of the packet. */
const binary: ValueDecoder = (reader, length, format, ctx) =>
  padded(reader.bytes(length), format, ctx);

/**
 * A nullable binary(n) arrives with its trailing zeros stripped, and an
 * all-zero one as one zero (02 §3.10): under `padBinary`, zeros put back
 * up to the format's length, which is n.
 */
function padded(bytes: Buffer, format: ValueFormat, ctx: ParseContext): Buffer {
  const { length } = format;
  if (!ctx.padBinary || format.userType !== UserType.BINARY || length === undefined) return bytes;
  if (bytes.length >= length) return bytes;
  const out = Buffer.alloc(length);
  bytes.copy(out);
  return out;
}

/** LONGBINARY: unichar and univarchar (usertype 34 or 35) are UTF-16, the rest bytes (02 §3.11). */
const longBinary: ValueDecoder = (reader, length, format, ctx) =>
  isUnichar(format.userType)
    ? readUnicode(reader, length, ctx)
    : padded(reader.bytes(length), format, ctx);

/** NUMERIC and DECIMAL, at the format's scale (02 §3.8). */
const numeric: ValueDecoder = (reader, length, format, ctx) =>
  readNumeric(reader, length, format.scale ?? 0, ctx.types.decimal);

const DECODERS: ReadonlyMap<number, ValueDecoder> = new Map<number, ValueDecoder>([
  [DataType.INT1, readInt1],
  [DataType.SINT1, readSInt1],
  [DataType.INT2, readInt2],
  [DataType.INT4, readInt4],
  [DataType.INT8, (reader, _length, _format, ctx) => readInt8(reader, ctx.types.bigint)],
  [DataType.INTN, (reader, length, _format, ctx) => readIntN(reader, length, ctx.types.bigint)],
  [DataType.UINT2, readUInt2],
  [DataType.UINT4, readUInt4],
  [DataType.UINT8, (reader, _length, _format, ctx) => readUInt8(reader, ctx.types.bigint)],
  [DataType.UINTN, (reader, length, _format, ctx) => readUIntN(reader, length, ctx.types.bigint)],
  [DataType.FLT4, readFlt4],
  [DataType.FLT8, readFlt8],
  [DataType.FLTN, readFltN],
  [DataType.BIT, readBit],
  [DataType.MONEY, (reader, _length, _format, ctx) => readMoney(reader, ctx.types.decimal)],
  [
    DataType.SHORTMONEY,
    (reader, _length, _format, ctx) => readShortMoney(reader, ctx.types.decimal),
  ],
  [
    DataType.MONEYN,
    (reader, length, _format, ctx) => readMoneyN(reader, length, ctx.types.decimal),
  ],
  [DataType.DATETIME, (reader, _length, _format, ctx) => readDateTime(reader, ctx.types)],
  [DataType.SHORTDATE, (reader, _length, _format, ctx) => readShortDate(reader, ctx.types)],
  [DataType.DATETIMN, (reader, length, _format, ctx) => readDateTimeN(reader, length, ctx.types)],
  [DataType.DATE, (reader, _length, _format, ctx) => readDate(reader, ctx.types)],
  [DataType.DATEN, (reader, length, _format, ctx) => readDateN(reader, length, ctx.types)],
  [DataType.TIME, (reader, _length, _format, ctx) => readTime(reader, ctx.types)],
  [DataType.TIMEN, (reader, length, _format, ctx) => readTimeN(reader, length, ctx.types)],
  [
    DataType.BIGDATETIMEN,
    (reader, length, _format, ctx) => readBigDateTime(reader, length, ctx.types),
  ],
  [DataType.BIGTIMEN, (reader, length, _format, ctx) => readBigTime(reader, length, ctx.types)],
  [DataType.NUMN, numeric],
  [DataType.DECN, numeric],
  [DataType.CHAR, text],
  [DataType.VARCHAR, text],
  [DataType.LONGCHAR, text],
  [DataType.SENSITIVITY, text],
  [DataType.BOUNDARY, text],
  [DataType.BINARY, binary],
  [DataType.VARBINARY, binary],
  [DataType.LONGBINARY, longBinary],
  [DataType.TEXT, text],
  [DataType.XML, text],
  [DataType.UNITEXT, unicode],
  [DataType.IMAGE, binary],
]);

/** The data as it was sent, for a datatype without a decoder (INTERVAL). */
const raw: ValueDecoder = (reader, length) => reader.bytes(length);

/** Text-pointer types: the pointer is `u8` length + bytes, then an 8-byte timestamp (02 §3.12). */
const TEXT_TIMESTAMP_LENGTH = 8;

/**
 * Whether a text pointer is the all-`ff` placeholder ASE sends for a
 * computed value (`convert(text, …)`, a CASE, a union branch), which has
 * no row behind it (02 §3.12).
 */
function isDummyPointer(pointer: Buffer): boolean {
  for (let i = 0; i < pointer.length; i++) if (pointer[i] !== 0xff) return false;
  return true;
}

/**
 * Reads one value of a ROW, ALTROW or PARAMS token, as `format` describes
 * it. In every type with a length before the data, a length of 0 means
 * NULL (02 §0.3). A datatype with no known framing is `EPROTOCOL`: there's
 * no finding where its value ends.
 *
 * TEXT, IMAGE, UNITEXT and XML values are their data, without the text
 * pointer and timestamp (02 §3.12). For them a text pointer of length 0 is
 * NULL, and so is the all-`ff` dummy pointer of a computed value with no
 * data after it: that is how ASE sends a computed NULL, since a real empty
 * text is one space (LIVE). A real pointer with no data after it is an
 * empty value, which only a `set textsize` too small for one character
 * gives (LIVE). BLOB values are read by `readBlob`.
 */
export function readValue(reader: ByteReader, format: ValueFormat, ctx: ParseContext): Value {
  if ((format.status & COLUMN_STATUS) !== 0 && (reader.u8() & STATUS_NULL) !== 0) return null;
  const read = READERS[format.dataType];
  if (read === undefined) throw noFraming(format);
  return read(reader, format, ctx);
}

/**
 * Steps over one value of a ROW, ALTROW or PARAMS token without decoding
 * it: the same framing as {@link readValue}, with the data skipped. The
 * parser uses it to find out whether a whole token has arrived before it
 * decodes the token again (ARCHITECTURE "Token stream parser").
 */
export function skipValue(reader: ByteReader, format: ValueFormat, ctx: ParseContext): void {
  if ((format.status & COLUMN_STATUS) !== 0 && (reader.u8() & STATUS_NULL) !== 0) return;
  const skip = SKIPPERS[format.dataType];
  if (skip === undefined) throw noFraming(format);
  skip(reader, format, ctx);
}

/** Frames and decodes (or skips) one value of a datatype, after any column-status byte. */
type ValueReader = (reader: ByteReader, format: ValueFormat, ctx: ParseContext) => Value;

/** Stands in for a value decoder when skipping: steps over the data. */
const skipData = (reader: ByteReader, length: number): null => {
  reader.skip(length);
  return null;
};

/**
 * The reader for a datatype's layout and decoder (or, with `skipping`,
 * the one that steps over its values), or `undefined` when its framing is
 * unknown.
 */
function valueReader(dataType: number, skipping: boolean): ValueReader | undefined {
  const decode: ValueDecoder = skipping ? skipData : (DECODERS.get(dataType) ?? raw);
  switch (layoutOf(dataType)) {
    case 'fixed': {
      const fixed = FIXED_LENGTHS.get(dataType);
      if (fixed === undefined) return undefined;
      return (reader, format, ctx) => decode(reader, fixed, format, ctx);
    }
    case 'length1':
    case 'numeric':
    case 'bigdatetime':
      return (reader, format, ctx) => {
        const length = reader.u8();
        return length === 0 ? null : decode(reader, length, format, ctx);
      };
    case 'length4':
      return (reader, format, ctx) => {
        const length = reader.u32();
        return length === 0 ? null : decode(reader, length, format, ctx);
      };
    case 'textptr':
      return (reader, format, ctx) => {
        const pointerLength = reader.u8();
        if (pointerLength === 0) return null;
        const pointer = reader.view(pointerLength);
        reader.skip(TEXT_TIMESTAMP_LENGTH);
        const length = reader.u32();
        if (length === 0 && isDummyPointer(pointer)) return null;
        return decode(reader, length, format, ctx);
      };
    case 'blob':
      return skipping
        ? (reader, format) => {
            skipBlob(reader, format.blobType ?? 0);
            return null;
          }
        : (reader, format, ctx) => readBlob(reader, format.blobType ?? 0, ctx);
    case undefined:
      return undefined;
  }
}

/**
 * The reader of every datatype by code, worked out once: a value is read
 * per row and column, so the lookups by layout and decoder aren't
 * repeated for each (docs/benchmarks.md).
 */
const READERS: readonly (ValueReader | undefined)[] = Array.from({ length: 256 }, (_, code) =>
  valueReader(code, false),
);

/** What steps over a value of every datatype by code, as `READERS` reads it. */
const SKIPPERS: readonly (ValueReader | undefined)[] = Array.from({ length: 256 }, (_, code) =>
  valueReader(code, true),
);

function noFraming(format: ValueFormat): AseError {
  return new AseError(
    'EPROTOCOL',
    `no known value layout for datatype ${dataTypeName(format.dataType)} (usertype ${format.userType})`,
  );
}

/**
 * Writes one value of a PARAMS token as `info` describes it: the
 * counterpart of {@link readValue}'s framing, for data already encoded
 * (02 §3.16). `data` is `null` for NULL: a length of 0 (02 §0.3), or for a
 * BLOB no chunks (02 §3.13). A fixed-length type has no NULL, and its data
 * must be exactly its size; a value too long for its length prefix is
 * refused, as the server would read the rest as tokens. TEXT, IMAGE,
 * UNITEXT and XML values are never sent (02 §3.12: BLOB instead).
 */
export function writeValue(writer: ByteWriter, info: TypeInfo, data: Uint8Array | null): void {
  const { dataType } = info;
  switch (layoutOf(dataType)) {
    case 'fixed': {
      const fixed = FIXED_LENGTHS.get(dataType);
      if (data === null || data.length !== fixed) {
        throw new RangeError(
          `a ${dataTypeName(dataType)} value is ${fixed} bytes, not ${data === null ? 'NULL' : data.length}`,
        );
      }
      writer.bytes(data);
      return;
    }
    case 'length1':
    case 'numeric':
    case 'bigdatetime':
      if (data === null) {
        writer.u8(0);
        return;
      }
      if (data.length === 0 || data.length > 0xff) {
        throw new RangeError(
          `a ${dataTypeName(dataType)} value can't be ${data.length} bytes long`,
        );
      }
      writer.u8(data.length).bytes(data);
      return;
    case 'length4':
      if (data === null) {
        writer.u32(0);
        return;
      }
      if (data.length === 0) {
        throw new RangeError(`a ${dataTypeName(dataType)} value can't be 0 bytes long`);
      }
      writer.u32(data.length).bytes(data);
      return;
    case 'blob':
      writeBlob(writer, data);
      return;
    case 'textptr':
    case undefined:
      throw new RangeError(`the driver doesn't send ${dataTypeName(dataType)} values`);
  }
}
