// The SQL types a parameter can be sent as (docs/protocol/02-datatypes.md
// §3.16, ecosystem.md §4.3 `TypedParam`): the `sql.Int`, `sql.VarChar(20)`,
// `sql.Decimal(10, 2)`... descriptors, and the `{ type, value }` objects
// that give a parameter's type instead of leaving it to the driver
// (./param-encoder.ts). M5.3 puts the descriptors on the `sql` tag.

import { AseError } from '../errors.ts';
import type { AseTypeName } from './column-metadata.ts';
import { MAX_PRECISION } from './numeric.ts';

/** The SQL types a parameter can be sent as: ASE's own names, as {@link AseTypeName} has them. */
export type ParamTypeName =
  | 'bit'
  | 'tinyint'
  | 'smallint'
  | 'int'
  | 'bigint'
  | 'unsigned smallint'
  | 'unsigned int'
  | 'unsigned bigint'
  | 'real'
  | 'float'
  | 'numeric'
  | 'decimal'
  | 'money'
  | 'smallmoney'
  | 'datetime'
  | 'smalldatetime'
  | 'date'
  | 'time'
  | 'bigdatetime'
  | 'bigtime'
  | 'char'
  | 'varchar'
  | 'unichar'
  | 'univarchar'
  | 'text'
  | 'unitext'
  | 'binary'
  | 'varbinary'
  | 'image';

const PARAM_TYPES: ReadonlySet<string> = new Set<ParamTypeName>([
  'bit',
  'tinyint',
  'smallint',
  'int',
  'bigint',
  'unsigned smallint',
  'unsigned int',
  'unsigned bigint',
  'real',
  'float',
  'numeric',
  'decimal',
  'money',
  'smallmoney',
  'datetime',
  'smalldatetime',
  'date',
  'time',
  'bigdatetime',
  'bigtime',
  'char',
  'varchar',
  'unichar',
  'univarchar',
  'text',
  'unitext',
  'binary',
  'varbinary',
  'image',
]);

/** The types that take a length: their declared length, as in SQL. */
const SIZED: ReadonlySet<string> = new Set<ParamTypeName>([
  'char',
  'varchar',
  'unichar',
  'univarchar',
  'binary',
  'varbinary',
]);

/** The types that take a precision and a scale. */
const DECIMAL: ReadonlySet<string> = new Set<ParamTypeName>(['numeric', 'decimal']);

/** The longest length a format can declare: a `u32` the server reads as signed. */
const MAX_LENGTH = 0x7fff_ffff;

/**
 * A SQL type to send a parameter as: what `sql.Int`, `sql.VarChar(20)`
 * and `sql.Decimal(10, 2)` are, and what a column's metadata gives
 * (`{ type: column.type }`).
 */
export interface SqlType {
  readonly type: ParamTypeName;
  /**
   * The declared length, as in SQL: bytes for char, varchar, binary and
   * varbinary; characters (UTF-16 code units) for unichar and univarchar.
   * A floor, not a limit: a longer value is sent whole, as ASE takes it,
   * and the length only makes room, for an output parameter say.
   */
  readonly length?: number;
  /** numeric and decimal: the digits in all, 1 to 38. Without it, the value's own. */
  readonly precision?: number;
  /**
   * numeric and decimal: the digits after the point, up to the precision.
   * A value with more is rounded half away from zero, as ASE rounds a
   * string it converts. Without it, the value's own.
   */
  readonly scale?: number;
}

/** A parameterised type left uncalled, `sql.VarChar` for `sql.VarChar()`: its value's own size. */
export type SqlTypeFactory = (...args: never[]) => SqlType;

/**
 * A parameter whose type is given rather than inferred:
 *
 * ```ts
 * { type: sql.Decimal(10, 2), value: '19.99' }
 * { type: 'decimal', precision: 10, scale: 2, value: '19.99' }
 * { type: column.type, value: edited }        // a GUI writing back a cell
 * ```
 *
 * `length`, `precision` and `scale` here override the type's. `value`
 * `null` or `undefined` sends a NULL of the type.
 */
export interface TypedParam {
  readonly type: SqlType | SqlTypeFactory | AseTypeName;
  readonly value: unknown;
  readonly length?: number;
  readonly precision?: number;
  readonly scale?: number;
  /** An output parameter of a procedure call (M5.4). */
  readonly output?: boolean;
}

/** A parameter's type with every override applied: what the encoder works from. */
export interface ResolvedType {
  readonly type: ParamTypeName;
  readonly length?: number;
  readonly precision?: number;
  readonly scale?: number;
}

/**
 * Whether `value` gives its type: a plain object (of any realm: one made
 * by `{}` or `Object.create(null)`) with a `type` of its own. A plain
 * object is no value of any SQL type, so it can't be mistaken for one.
 */
export function isTypedParam(value: unknown): value is TypedParam {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  const plain = proto === null || Object.getPrototypeOf(proto) === null;
  return plain && Object.hasOwn(value, 'type');
}

/**
 * The type a {@link TypedParam} asks for, its overrides applied. Throws
 * `EPARAM` for a type that isn't one, a length on a type that takes none,
 * and a length, precision or scale out of range.
 */
export function resolveType(param: TypedParam): ResolvedType {
  let { type } = param;
  if (typeof type === 'function' && FACTORIES.has(type)) type = type();
  let base: SqlType;
  if (typeof type === 'string') {
    base = { type: type as ParamTypeName };
  } else if (typeof type === 'object' && type !== null && typeof type.type === 'string') {
    base = type;
  } else {
    throw new AseError('EPARAM', `${describe(type)} is no SQL type: use sql.Int, 'int'...`);
  }
  if (!PARAM_TYPES.has(base.type)) {
    throw new AseError('EPARAM', `${base.type} isn't a type the driver can send a parameter as`);
  }
  const resolved = {
    type: base.type,
    length: param.length ?? base.length,
    precision: param.precision ?? base.precision,
    scale: param.scale ?? base.scale,
  };
  check(resolved, (message) => new AseError('EPARAM', message));
  return withoutUndefined(resolved);
}

/** Checks a type's length, precision and scale, failing with what `fail` makes of the problem. */
function check(
  type: {
    type: ParamTypeName;
    length?: number | undefined;
    precision?: number | undefined;
    scale?: number | undefined;
  },
  fail: (message: string) => Error,
): void {
  const { length, precision, scale } = type;
  if (length !== undefined) {
    if (!SIZED.has(type.type)) throw fail(`${type.type} takes no length`);
    if (!(Number.isInteger(length) && length >= 1 && length <= MAX_LENGTH)) {
      throw fail(`a ${type.type}'s length is 1 to ${MAX_LENGTH}, not ${length}`);
    }
  }
  if (precision !== undefined || scale !== undefined) {
    if (!DECIMAL.has(type.type)) throw fail(`${type.type} takes no precision or scale`);
    if (
      precision !== undefined &&
      !(Number.isInteger(precision) && precision >= 1 && precision <= MAX_PRECISION)
    ) {
      throw fail(`a ${type.type}'s precision is 1 to ${MAX_PRECISION}, not ${precision}`);
    }
    if (scale !== undefined) {
      const most = precision ?? MAX_PRECISION;
      if (!(Number.isInteger(scale) && scale >= 0 && scale <= most)) {
        throw fail(`a ${type.type}(${precision ?? 'p'}, s)'s scale is 0 to ${most}, not ${scale}`);
      }
    }
  }
}

function withoutUndefined(type: {
  type: ParamTypeName;
  length: number | undefined;
  precision: number | undefined;
  scale: number | undefined;
}): ResolvedType {
  return {
    type: type.type,
    ...(type.length !== undefined && { length: type.length }),
    ...(type.precision !== undefined && { precision: type.precision }),
    ...(type.scale !== undefined && { scale: type.scale }),
  };
}

function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'function') return 'a function';
  return value === null ? 'null' : typeof value;
}

/** A type with no arguments. */
function fixed(type: ParamTypeName): SqlType {
  return Object.freeze({ type });
}

/** A type with a length. A bad argument is a `RangeError`: it's in the code, not the data. */
function sized(type: ParamTypeName): (length?: number) => SqlType {
  const factory = (length?: number): SqlType => {
    const made = { type, ...(length !== undefined && { length }) };
    check(made, (message) => new RangeError(message));
    return Object.freeze(made);
  };
  FACTORIES.add(factory);
  return factory;
}

/** A type with a precision and a scale. */
function decimal(type: ParamTypeName): (precision?: number, scale?: number) => SqlType {
  const factory = (precision?: number, scale?: number): SqlType => {
    const made = {
      type,
      ...(precision !== undefined && { precision }),
      ...(scale !== undefined && { scale }),
    };
    check(made, (message) => new RangeError(message));
    return Object.freeze(made);
  };
  FACTORIES.add(factory);
  return factory;
}

/** The parameterised types, which may be used uncalled. */
const FACTORIES = new WeakSet<object>();

/** The SQL types, by the names they go by on `sql` (`sql.Int`, `sql.VarChar(20)`). */
export interface SqlTypes {
  readonly Bit: SqlType;
  readonly TinyInt: SqlType;
  readonly SmallInt: SqlType;
  readonly Int: SqlType;
  readonly BigInt: SqlType;
  readonly UnsignedSmallInt: SqlType;
  readonly UnsignedInt: SqlType;
  readonly UnsignedBigInt: SqlType;
  readonly Real: SqlType;
  readonly Float: SqlType;
  /** `numeric(precision, scale)`; uncalled or without arguments, the value's own. */
  readonly Numeric: (precision?: number, scale?: number) => SqlType;
  /** `decimal(precision, scale)`; uncalled or without arguments, the value's own. */
  readonly Decimal: (precision?: number, scale?: number) => SqlType;
  readonly Money: SqlType;
  readonly SmallMoney: SqlType;
  readonly DateTime: SqlType;
  readonly SmallDateTime: SqlType;
  readonly Date: SqlType;
  readonly Time: SqlType;
  readonly BigDateTime: SqlType;
  readonly BigTime: SqlType;
  /** `char(length)`, in bytes. */
  readonly Char: (length?: number) => SqlType;
  /** `varchar(length)`, in bytes. */
  readonly VarChar: (length?: number) => SqlType;
  /** `unichar(length)`, in characters. */
  readonly UniChar: (length?: number) => SqlType;
  /** `univarchar(length)`, in characters. */
  readonly UniVarChar: (length?: number) => SqlType;
  readonly Text: SqlType;
  readonly UniText: SqlType;
  /** `binary(length)`, in bytes. */
  readonly Binary: (length?: number) => SqlType;
  /** `varbinary(length)`, in bytes. */
  readonly VarBinary: (length?: number) => SqlType;
  readonly Image: SqlType;
}

export const sqlTypes: SqlTypes = Object.freeze({
  Bit: fixed('bit'),
  TinyInt: fixed('tinyint'),
  SmallInt: fixed('smallint'),
  Int: fixed('int'),
  BigInt: fixed('bigint'),
  UnsignedSmallInt: fixed('unsigned smallint'),
  UnsignedInt: fixed('unsigned int'),
  UnsignedBigInt: fixed('unsigned bigint'),
  Real: fixed('real'),
  Float: fixed('float'),
  Numeric: decimal('numeric'),
  Decimal: decimal('decimal'),
  Money: fixed('money'),
  SmallMoney: fixed('smallmoney'),
  DateTime: fixed('datetime'),
  SmallDateTime: fixed('smalldatetime'),
  Date: fixed('date'),
  Time: fixed('time'),
  BigDateTime: fixed('bigdatetime'),
  BigTime: fixed('bigtime'),
  Char: sized('char'),
  VarChar: sized('varchar'),
  UniChar: sized('unichar'),
  UniVarChar: sized('univarchar'),
  Text: fixed('text'),
  UniText: fixed('unitext'),
  Binary: sized('binary'),
  VarBinary: sized('varbinary'),
  Image: fixed('image'),
});
