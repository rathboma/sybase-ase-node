// The TDS datatypes (docs/protocol/02-datatypes.md §2.2) and the type
// information that ROWFMT, ROWFMT2, PARAMFMT and PARAMFMT2 carry for each
// column or parameter (§2.1). A format token can be read only if every
// datatype in it is known: the type decides how many bytes of length
// information follow it.

import { AseError } from '../errors.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';
import type { ByteWriter } from '../protocol/bytes/byte-writer.ts';
import type { ParseContext } from '../protocol/tokens/token-stream-parser.ts';

/** Datatype tokens (02 §2.2), including the ones ASE 16 never sends. */
export const DataType = {
  VOID: 0x1f,
  IMAGE: 0x22,
  TEXT: 0x23,
  BLOB: 0x24,
  VARBINARY: 0x25,
  INTN: 0x26,
  VARCHAR: 0x27,
  BINARY: 0x2d,
  INTERVAL: 0x2e,
  CHAR: 0x2f,
  INT1: 0x30,
  DATE: 0x31,
  BIT: 0x32,
  TIME: 0x33,
  INT2: 0x34,
  INT4: 0x38,
  SHORTDATE: 0x3a,
  FLT4: 0x3b,
  MONEY: 0x3c,
  DATETIME: 0x3d,
  FLT8: 0x3e,
  UINT2: 0x41,
  UINT4: 0x42,
  UINT8: 0x43,
  UINTN: 0x44,
  SENSITIVITY: 0x67,
  BOUNDARY: 0x68,
  DECN: 0x6a,
  NUMN: 0x6c,
  FLTN: 0x6d,
  MONEYN: 0x6e,
  DATETIMN: 0x6f,
  SHORTMONEY: 0x7a,
  DATEN: 0x7b,
  TIMEN: 0x93,
  XML: 0xa3,
  UNITEXT: 0xae,
  LONGCHAR: 0xaf,
  SINT1: 0xb0,
  BIGDATETIMEN: 0xbb,
  BIGTIMEN: 0xbc,
  BIGDATETIME: 0xbd,
  BIGTIME: 0xbe,
  INT8: 0xbf,
  LONGBINARY: 0xe1,
} as const;

/**
 * The longest length a format can declare: a `u32` the server reads as
 * signed. A long parameter whose length isn't given declares it, as
 * CT-Lib's and jConnect's do.
 */
export const MAX_DECLARED_LENGTH = 0x7fff_ffff;

/**
 * The system usertypes the driver acts on (02 §2.3): a format's usertype
 * tells unichar from binary on the wire, and a procedure call's BLOB
 * parameter declares one. Most user-defined types arrive with their own
 * usertype (100 and up), but one based on univarchar arrived as 35 (LIVE).
 */
export const UserType = {
  /** binary(n): a nullable one arrives as VARBINARY or LONGBINARY with usertype 3. */
  BINARY: 3,
  TEXT: 19,
  IMAGE: 20,
  UNICHAR: 34,
  UNIVARCHAR: 35,
  UNITEXT: 36,
} as const;

export type DataTypeName = keyof typeof DataType;

const NAMES: ReadonlyMap<number, DataTypeName> = new Map(
  Object.entries(DataType).map(([name, code]) => [code, name as DataTypeName]),
);

/** The datatype's name, or its code in hex (`DATATYPE_0x99`) if it has none. */
export function dataTypeName(code: number): string {
  return NAMES.get(code) ?? `DATATYPE_0x${code.toString(16).padStart(2, '0')}`;
}

/**
 * What a format holds about a column's or parameter's type, after the
 * datatype byte and before the locale (02 §2.1). Which fields are present
 * depends on the datatype.
 */
export interface TypeInfo {
  /** The datatype token: one of {@link DataType}. */
  readonly dataType: number;
  /**
   * The maximum length of a value in bytes, for every type that isn't
   * fixed-length. Don't size buffers from it: ASE can send longer values
   * (02 §0.9) and echoes a parameter's actual length here (02 §2.4).
   */
  readonly length?: number;
  /** NUMN and DECN. */
  readonly precision?: number;
  /** NUMN and DECN; for BIGDATETIMEN and BIGTIMEN, the fraction digits (always 6). */
  readonly scale?: number;
  /** TEXT, IMAGE, UNITEXT and XML: the column's base table, empty for a computed value. */
  readonly tableName?: string;
  /** BLOB: what kind of object (02 §3.13-3.14). */
  readonly blobType?: number;
  /** BLOB: the class id, often empty. */
  readonly classId?: string;
}

/**
 * The length-information classes of 02 §2.1. Each also says how a value of
 * the type is framed in ROW and PARAMS (§2.2): `fixed` types have no length
 * before their data; `length1`, `numeric` and `bigdatetime` a `u8` length;
 * `length4` a `u32` length; `textptr` and `blob` their own layouts (§3.12,
 * §3.13).
 */
export type Layout =
  | 'fixed'
  | 'length1'
  | 'numeric'
  | 'bigdatetime'
  | 'length4'
  | 'textptr'
  | 'blob';

const LAYOUTS: ReadonlyMap<number, Layout> = new Map<number, Layout>([
  ...(
    [
      'INT1',
      'INT2',
      'INT4',
      'INT8',
      'UINT2',
      'UINT4',
      'UINT8',
      'SINT1',
      'FLT4',
      'FLT8',
      'BIT',
      'MONEY',
      'SHORTMONEY',
      'DATETIME',
      'SHORTDATE',
      'DATE',
      'TIME',
      'INTERVAL',
      'VOID',
    ] as const
  ).map((name) => [DataType[name], 'fixed'] as const),
  ...(
    [
      'INTN',
      'UINTN',
      'FLTN',
      'MONEYN',
      'DATETIMN',
      'DATEN',
      'TIMEN',
      'CHAR',
      'VARCHAR',
      'BINARY',
      'VARBINARY',
      'SENSITIVITY',
      'BOUNDARY',
    ] as const
  ).map((name) => [DataType[name], 'length1'] as const),
  [DataType.NUMN, 'numeric'],
  [DataType.DECN, 'numeric'],
  [DataType.BIGDATETIMEN, 'bigdatetime'],
  [DataType.BIGTIMEN, 'bigdatetime'],
  [DataType.LONGCHAR, 'length4'],
  [DataType.LONGBINARY, 'length4'],
  [DataType.TEXT, 'textptr'],
  [DataType.IMAGE, 'textptr'],
  [DataType.UNITEXT, 'textptr'],
  [DataType.XML, 'textptr'],
  [DataType.BLOB, 'blob'],
]);

/** The type's layout class, or `undefined` for a datatype outside the master table. */
export function layoutOf(dataType: number): Layout | undefined {
  return LAYOUTS.get(dataType);
}

/**
 * The size of a value of each `fixed` datatype (02 §2.2). VOID has none:
 * it never carries a value, so it isn't here, and has no value reader
 * either: ASE was never seen sending a VOID column (#94).
 */
export const FIXED_LENGTHS: ReadonlyMap<number, number> = new Map([
  [DataType.INT1, 1],
  [DataType.SINT1, 1],
  [DataType.BIT, 1],
  [DataType.INT2, 2],
  [DataType.UINT2, 2],
  [DataType.INT4, 4],
  [DataType.UINT4, 4],
  [DataType.FLT4, 4],
  [DataType.SHORTMONEY, 4],
  [DataType.SHORTDATE, 4],
  [DataType.DATE, 4],
  [DataType.TIME, 4],
  [DataType.INT8, 8],
  [DataType.UINT8, 8],
  [DataType.FLT8, 8],
  [DataType.MONEY, 8],
  [DataType.DATETIME, 8],
  [DataType.INTERVAL, 8],
]);

/**
 * Reads the length information that follows the datatype byte in a
 * format (02 §2.1). A datatype outside the master table is `EPROTOCOL`:
 * there's no telling how much of the format it takes up. So are BIGDATETIME
 * and BIGTIME, which ASE only ever sends as their "N" forms.
 */
export function readTypeInfo(reader: ByteReader, dataType: number, ctx: ParseContext): TypeInfo {
  switch (LAYOUTS.get(dataType)) {
    case 'fixed':
      return { dataType };
    case 'length1':
      return { dataType, length: reader.u8() };
    case 'numeric':
      return { dataType, length: reader.u8(), precision: reader.u8(), scale: reader.u8() };
    case 'bigdatetime':
      return { dataType, length: reader.u8(), scale: reader.u8() };
    case 'length4':
      return { dataType, length: reader.u32() };
    case 'textptr': {
      const length = reader.u32();
      return { dataType, length, tableName: ctx.decodeText(reader.view(reader.u16())) };
    }
    case 'blob': {
      const blobType = reader.u8();
      return { dataType, blobType, classId: ctx.decodeText(reader.view(reader.u16())) };
    }
    case undefined:
      throw new AseError(
        'EPROTOCOL',
        `no known type information layout for datatype ${dataTypeName(dataType)}`,
      );
  }
}

/**
 * Writes the length information that follows the datatype byte in a
 * format: the counterpart of {@link readTypeInfo}, for PARAMFMT and
 * PARAMFMT2 (02 §2.1). `encodeText` encodes a TEXT/IMAGE table name or a
 * BLOB class id in the session charset. A field the layout needs and
 * `info` lacks is written as 0, and a datatype outside the master table
 * throws: the driver never sends one.
 */
export function writeTypeInfo(
  writer: ByteWriter,
  info: TypeInfo,
  encodeText: (text: string) => Uint8Array,
): void {
  const { dataType } = info;
  switch (LAYOUTS.get(dataType)) {
    case 'fixed':
      return;
    case 'length1':
      writer.u8(info.length ?? 0);
      return;
    case 'numeric':
      writer
        .u8(info.length ?? 0)
        .u8(info.precision ?? 0)
        .u8(info.scale ?? 0);
      return;
    case 'bigdatetime':
      writer.u8(info.length ?? 0).u8(info.scale ?? 0);
      return;
    case 'length4':
      writer.u32(info.length ?? 0);
      return;
    case 'textptr': {
      const table = encodeText(info.tableName ?? '');
      writer
        .u32(info.length ?? 0)
        .u16(table.length)
        .bytes(table);
      return;
    }
    case 'blob': {
      const classId = encodeText(info.classId ?? '');
      writer
        .u8(info.blobType ?? 0)
        .u16(classId.length)
        .bytes(classId);
      return;
    }
    case undefined:
      throw new RangeError(
        `no known type information layout for datatype ${dataTypeName(dataType)}`,
      );
  }
}

/**
 * A LONGBINARY that is UTF-16 text: usertype 34 (unichar) or 35
 * (univarchar), as unichar data goes as a parameter (02 §3.11).
 */
export function isUnicodeLongBinary(info: TypeInfo, userType = 0): boolean {
  return (
    info.dataType === DataType.LONGBINARY &&
    (userType === UserType.UNICHAR || userType === UserType.UNIVARCHAR)
  );
}

/**
 * How a format goes on the wire, for messages: `INTN(4)`, `NUMN(10, 2)`,
 * `VARCHAR`, `BLOB 3`, `LONGBINARY usertype 35`.
 */
export function describeFormat(info: TypeInfo, userType = 0): string {
  const name = dataTypeName(info.dataType);
  switch (info.dataType) {
    case DataType.INTN:
    case DataType.UINTN:
    case DataType.FLTN:
    case DataType.MONEYN:
    case DataType.DATETIMN:
      return `${name}(${info.length})`;
    case DataType.NUMN:
    case DataType.DECN:
      return `${name}(${info.precision}, ${info.scale})`;
    case DataType.BLOB:
      return `BLOB ${info.blobType}`;
    case DataType.LONGBINARY:
      return userType === 0 ? name : `${name} usertype ${userType}`;
    default:
      return name;
  }
}
