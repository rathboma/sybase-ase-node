// What a result column is, for the public API (docs/research/ecosystem.md
// §4.3): a row format's column (ROWFMT/ROWFMT2) with its SQL type named
// and its status bits spelled out.

import { type AltColumnFormat, AltOperator } from '../protocol/tokens/altfmt.ts';
import { type ColumnFormat, ColumnStatus } from '../protocol/tokens/rowfmt.ts';
import { DataType, UserType } from './datatypes.ts';

/** The SQL type of a column, as ASE names it. */
export type AseTypeName =
  | 'tinyint'
  | 'smallint'
  | 'int'
  | 'bigint'
  | 'unsigned smallint'
  | 'unsigned int'
  | 'unsigned bigint'
  | 'real'
  | 'float'
  | 'bit'
  | 'money'
  | 'smallmoney'
  | 'datetime'
  | 'smalldatetime'
  | 'date'
  | 'time'
  | 'bigdatetime'
  | 'bigtime'
  | 'numeric'
  | 'decimal'
  | 'char'
  | 'varchar'
  | 'unichar'
  | 'univarchar'
  | 'text'
  | 'unitext'
  | 'xml'
  | 'binary'
  | 'varbinary'
  | 'image'
  | 'text_locator'
  | 'image_locator'
  | 'unitext_locator'
  | 'java'
  | 'sensitivity'
  | 'boundary'
  | 'interval'
  | 'void';

export interface ColumnMetadata {
  /** 0-based position in the row format, hidden columns included. */
  readonly index: number;
  /** The alias if there is one, else the column name; empty for an unnamed expression. */
  readonly name: string;
  readonly type: AseTypeName;
  /** The TDS datatype it arrives as (02 §2.2). */
  readonly wireType: number;
  /** ASE's usertype (02 §2.3): ≥ 100 for a user-defined type. */
  readonly userType: number;
  /** The maximum length in bytes, for types that aren't fixed-length. Values can be longer (02 §0.9). */
  readonly length?: number;
  readonly precision?: number;
  readonly scale?: number;
  readonly nullable: boolean;
  readonly identity: boolean;
  /** ASE sets it on ordinary result columns too, so it's no promise (03 §5.1). */
  readonly updatable: boolean;
  /** Sent in the rows without being asked for: browse-mode and cursor key columns. */
  readonly hidden: boolean;
  /** For a column of a table, in a wide row format (ROWFMT2): its database. */
  readonly catalog?: string;
  /** For a column of a table, in a wide row format: the table's owner. */
  readonly schema?: string;
  /** For a column of a table, in a wide row format: the table. */
  readonly table?: string;
  /** For a column of a table, in a wide row format: its name in the table. */
  readonly baseColumn?: string;
  /** For a column of COMPUTE rows (a result set with `compute`): its aggregate. */
  readonly aggregate?: ComputeAggregate;
}

/** The aggregate of a `compute` clause's column. */
export type ComputeAggregate = 'count' | 'count_big' | 'sum' | 'avg' | 'min' | 'max';

const AGGREGATES: ReadonlyMap<number, ComputeAggregate> = new Map<number, ComputeAggregate>([
  [AltOperator.COUNT, 'count'],
  [AltOperator.COUNT_BIG, 'count_big'],
  [AltOperator.SUM, 'sum'],
  [AltOperator.AVG, 'avg'],
  [AltOperator.MIN, 'min'],
  [AltOperator.MAX, 'max'],
]);

// The usertypes of ASE's system types (02 §2.3, LIVE). They name the SQL
// type even when the server sent it as another datatype (a NOT NULL or
// nullable form, or a downgrade for want of a capability, 02 §2.4). Like
// jConnect, the aliases name their base type (sysname and longsysname
// varchar, nchar char, nvarchar varchar, timestamp varbinary): the
// usertype tells them apart.
const USER_TYPES: ReadonlyMap<number, AseTypeName> = new Map<number, AseTypeName>([
  [1, 'char'],
  [2, 'varchar'],
  [3, 'binary'],
  [4, 'varbinary'],
  [5, 'tinyint'],
  [6, 'smallint'],
  [7, 'int'],
  [8, 'float'],
  [10, 'numeric'],
  [11, 'money'],
  [12, 'datetime'],
  [16, 'bit'],
  [18, 'varchar'],
  [UserType.TEXT, 'text'],
  [UserType.IMAGE, 'image'],
  [21, 'smallmoney'],
  [22, 'smalldatetime'],
  [23, 'real'],
  [24, 'char'],
  [25, 'varchar'],
  [26, 'decimal'],
  [27, 'decimal'],
  [28, 'numeric'],
  [UserType.UNICHAR, 'unichar'],
  [UserType.UNIVARCHAR, 'univarchar'],
  [UserType.UNITEXT, 'unitext'],
  [37, 'date'],
  [38, 'time'],
  [42, 'varchar'],
  [43, 'bigint'],
  [44, 'unsigned smallint'],
  [45, 'unsigned int'],
  [46, 'unsigned bigint'],
  [48, 'bigdatetime'],
  [49, 'bigtime'],
  [80, 'varbinary'],
]);

const DATA_TYPES: ReadonlyMap<number, AseTypeName> = new Map<number, AseTypeName>([
  [DataType.INT1, 'tinyint'],
  [DataType.SINT1, 'tinyint'],
  [DataType.INT2, 'smallint'],
  [DataType.INT4, 'int'],
  [DataType.INT8, 'bigint'],
  [DataType.UINT2, 'unsigned smallint'],
  [DataType.UINT4, 'unsigned int'],
  [DataType.UINT8, 'unsigned bigint'],
  [DataType.FLT4, 'real'],
  [DataType.FLT8, 'float'],
  [DataType.BIT, 'bit'],
  [DataType.MONEY, 'money'],
  [DataType.SHORTMONEY, 'smallmoney'],
  [DataType.DATETIME, 'datetime'],
  [DataType.SHORTDATE, 'smalldatetime'],
  [DataType.DATE, 'date'],
  [DataType.DATEN, 'date'],
  [DataType.TIME, 'time'],
  [DataType.TIMEN, 'time'],
  [DataType.BIGDATETIMEN, 'bigdatetime'],
  [DataType.BIGDATETIME, 'bigdatetime'],
  [DataType.BIGTIMEN, 'bigtime'],
  [DataType.BIGTIME, 'bigtime'],
  [DataType.NUMN, 'numeric'],
  [DataType.DECN, 'decimal'],
  [DataType.CHAR, 'char'],
  [DataType.VARCHAR, 'varchar'],
  [DataType.LONGCHAR, 'varchar'],
  [DataType.BINARY, 'binary'],
  [DataType.VARBINARY, 'varbinary'],
  [DataType.LONGBINARY, 'varbinary'],
  [DataType.TEXT, 'text'],
  [DataType.IMAGE, 'image'],
  [DataType.UNITEXT, 'unitext'],
  [DataType.XML, 'xml'],
  [DataType.SENSITIVITY, 'sensitivity'],
  [DataType.BOUNDARY, 'boundary'],
  [DataType.INTERVAL, 'interval'],
  [DataType.VOID, 'void'],
]);

// The "N" types whose SQL type depends on the format's length.
const BY_LENGTH: ReadonlyMap<number, ReadonlyMap<number, AseTypeName>> = new Map([
  [
    DataType.INTN,
    new Map<number, AseTypeName>([
      [1, 'tinyint'],
      [2, 'smallint'],
      [4, 'int'],
      [8, 'bigint'],
    ]),
  ],
  [
    DataType.UINTN,
    // No length 1: ASE's tinyint is unsigned already and travels as INTN(1);
    // a UINTN(1) was never seen (#94), and would have no name.
    new Map<number, AseTypeName>([
      [2, 'unsigned smallint'],
      [4, 'unsigned int'],
      [8, 'unsigned bigint'],
    ]),
  ],
  [
    DataType.FLTN,
    new Map<number, AseTypeName>([
      [4, 'real'],
      [8, 'float'],
    ]),
  ],
  [
    DataType.MONEYN,
    new Map<number, AseTypeName>([
      [4, 'smallmoney'],
      [8, 'money'],
    ]),
  ],
  [
    DataType.DATETIMN,
    new Map<number, AseTypeName>([
      [4, 'smalldatetime'],
      [8, 'datetime'],
    ]),
  ],
]);

// BLOB columns by blob type (02 §3.13-3.14).
const BLOB_TYPES: ReadonlyMap<number, AseTypeName> = new Map<number, AseTypeName>([
  [1, 'java'],
  [2, 'java'],
  [3, 'text'],
  [4, 'image'],
  [5, 'unitext'],
  [6, 'text_locator'],
  [7, 'image_locator'],
  [8, 'unitext_locator'],
]);

/**
 * The SQL type of a column or parameter: the usertype's when it is one of
 * ASE's system types, else (a user-defined type, a LOB locator's usertype
 * 0) the one the datatype implies. A datatype that leaves it open (INTN
 * with an unusual length, a BLOB of an unknown kind) falls back to the
 * widest reading.
 */
export function typeName(format: ColumnFormat): AseTypeName {
  const byUserType = USER_TYPES.get(format.userType);
  if (byUserType !== undefined) return byUserType;
  const { dataType } = format;
  if (dataType === DataType.BLOB) return BLOB_TYPES.get(format.blobType ?? 0) ?? 'image';
  const byLength = BY_LENGTH.get(dataType);
  if (byLength !== undefined) {
    return byLength.get(format.length ?? 0) ?? [...byLength.values()].at(-1) ?? 'void';
  }
  return DATA_TYPES.get(dataType) ?? 'void';
}

/**
 * The public description of the column at `index` of a row format. An
 * expression has no catalog, schema, table or base column: ROWFMT2 sends
 * them empty, and its column name is the alias (03 §5.1, LIVE L14).
 */
export function columnMetadata(format: ColumnFormat, index: number): ColumnMetadata {
  const { status, catalog, schema, table, column } = format;
  const has = (bit: number): boolean => (status & bit) !== 0;
  return {
    index,
    name: format.label !== '' ? format.label : (format.column ?? ''),
    type: typeName(format),
    wireType: format.dataType,
    userType: format.userType,
    ...(format.length !== undefined && { length: format.length }),
    ...(format.precision !== undefined && { precision: format.precision }),
    ...(format.scale !== undefined && { scale: format.scale }),
    nullable: has(ColumnStatus.NULL_ALLOWED),
    identity: has(ColumnStatus.IDENTITY),
    updatable: has(ColumnStatus.UPDATABLE),
    hidden: has(ColumnStatus.HIDDEN),
    ...(catalog && { catalog }),
    ...(schema && { schema }),
    ...(table && { table, ...(column && { baseColumn: column }) }),
  };
}

/**
 * The public description of the column at `index` of a compute clause's
 * ALTFMT, which aggregates the row-format column named `operand`. It is
 * named as the clause wrote it (`sum(price)`), unless the server sent an
 * ALTNAME name, which ASE never does (03 §5.3). The ALTFMT's usertype is
 * the operand's, so only `min` and `max`, whose value has the operand's
 * type, take their SQL type from it; the others take it from the
 * datatype (`sum` of a smallint is an int, `count_big` a bigint).
 */
export function computeColumnMetadata(
  format: AltColumnFormat,
  index: number,
  operand: string,
  altName: string,
): ColumnMetadata {
  const aggregate = AGGREGATES.get(format.operator);
  const keepsType = aggregate === 'min' || aggregate === 'max';
  const counts = aggregate === 'count' || aggregate === 'count_big';
  const fn = aggregate ?? `op${format.operator.toString(16).padStart(2, '0')}`;
  return {
    index,
    name: altName !== '' ? altName : `${fn}(${operand})`,
    // A rowfmt label isn't needed: typeName reads the usertype and type info only.
    type: typeName({ ...format, label: '', userType: keepsType ? format.userType : 0 }),
    wireType: format.dataType,
    userType: format.userType,
    ...(format.length !== undefined && { length: format.length }),
    ...(format.precision !== undefined && { precision: format.precision }),
    ...(format.scale !== undefined && { scale: format.scale }),
    // ALTFMT has no column status: an aggregate over no non-NULL values is NULL, a count never is.
    nullable: !counts,
    identity: false,
    updatable: false,
    hidden: false,
    ...(aggregate !== undefined && { aggregate }),
  };
}
