// The SQL types a parameter can be sent as (docs/protocol/02-datatypes.md
// §3.16, ecosystem.md §4.3 `TypedParam`): the `sql.Int`, `sql.VarChar(20)`,
// `sql.Decimal(10, 2)`... descriptors, and the `{ type, value }` objects
// that give a parameter's type instead of leaving it to the driver
// (./param-encoder.ts). The `sql` tag holds the descriptors (src/sql/statement.ts).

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

/** Whether the type takes a length: char, varchar, unichar, univarchar, binary, varbinary. */
export function takesLength(type: ParamTypeName): boolean {
  return SIZED.has(type);
}

/** Whether the type takes a precision and a scale: numeric and decimal. */
export function takesPrecision(type: ParamTypeName): boolean {
  return DECIMAL.has(type);
}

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
   * string it converts. Without it, 0 when a precision is given
   * (`numeric(10)` is `numeric(10, 0)`, as in SQL), else the value's own.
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
 * { type: column, value: edited }             // a GUI writing back a cell
 * { type: column.type, value: edited }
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
  /**
   * An output parameter of a procedure call (`conn.callProcedure()`): the
   * procedure's value comes back in `outputParams`, and `value`, if any,
   * goes in. Sized as the type says, else as wide as the type goes (see
   * {@link output}). `query()` refuses it.
   */
  readonly output?: boolean;
}

/**
 * An output parameter of a procedure call: `sql.Output(sql.Int)`, or
 * `sql.Output(sql.Int, 5)` to pass 5 in as well. The same as `{ type,
 * value, output: true }`. Its value comes back in the call's
 * `outputParams`, converted to `type` by the server.
 *
 * A length, precision or scale given bounds what comes back: the server
 * cuts a `sql.VarChar(10)` output to 10 bytes, and a `sql.Decimal(10, 2)`
 * output whose value has more decimals is an error (241). Without one, a
 * char or binary output is as long as the server returns (16 384 bytes),
 * and a numeric or decimal output has precision 38 and the value's scale,
 * 0 for none: give the procedure's scale for a fraction. Throws `EPARAM`
 * for a type that isn't one.
 */
export function output(type: TypedParam['type'], value: unknown = null): TypedParam {
  const param: TypedParam = { type, value, output: true };
  resolveType(param);
  return Object.freeze(param);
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

/** What a typed parameter may say. Anything else is a mistake (`lenght`), refused. */
const PARAM_KEYS: ReadonlySet<string> = new Set([
  'type',
  'value',
  'length',
  'precision',
  'scale',
  'output',
]);

/**
 * The type a {@link TypedParam} asks for, its overrides applied. A type
 * name is ASE's, whatever its case. A type object's length, precision and
 * scale count only where its type takes them and they're in range: a
 * column's metadata has a length for every type (its bytes on the wire).
 * The parameter's own must fit its type. Throws `EPARAM` for a type that
 * isn't one, a key a typed parameter doesn't have, and a length,
 * precision or scale of the parameter's that doesn't fit.
 */
export function resolveType(param: TypedParam): ResolvedType {
  for (const key of Object.keys(param)) {
    if (!PARAM_KEYS.has(key)) {
      throw new AseError(
        'EPARAM',
        `a typed parameter has no ${key}: it takes ${[...PARAM_KEYS].join(', ')}`,
      );
    }
  }
  let { type } = param;
  if (typeof type === 'function' && FACTORIES.has(type)) type = type();
  let name: string;
  let fromType: SqlType | undefined;
  if (typeof type === 'string') {
    name = type;
  } else if (typeof type === 'object' && type !== null && typeof type.type === 'string') {
    name = type.type;
    fromType = type;
  } else {
    throw new AseError('EPARAM', `${describe(type)} is no SQL type: use sql.Int, 'int'...`);
  }
  name = name.toLowerCase();
  if (!PARAM_TYPES.has(name)) {
    throw new AseError('EPARAM', `${name} isn't a type the driver can send a parameter as`);
  }
  const paramType = name as ParamTypeName;
  const own = {
    type: paramType,
    length: param.length,
    precision: param.precision,
    scale: param.scale,
  };
  check(own, (message) => new AseError('EPARAM', message));
  const base = fromType === undefined ? {} : applicable(paramType, fromType);
  const resolved = {
    type: paramType,
    length: own.length ?? base.length,
    precision: own.precision ?? base.precision,
    scale: own.scale ?? base.scale,
  };
  check(resolved, (message) => new AseError('EPARAM', message));
  return withoutUndefined(resolved);
}

/** A type object's length, precision and scale that `type` takes and that are in range. */
function applicable(
  type: ParamTypeName,
  object: SqlType,
): { length?: number; precision?: number; scale?: number } {
  const valid = (fields: {
    length?: number | undefined;
    precision?: number | undefined;
    scale?: number | undefined;
  }): boolean => {
    try {
      check({ type, ...fields }, (message) => new RangeError(message));
      return true;
    } catch {
      return false;
    }
  };
  const { length, precision, scale } = object;
  const sized = SIZED.has(type) && length !== undefined && valid({ length });
  const exact = DECIMAL.has(type) && valid({ precision, scale });
  return {
    ...(sized && { length }),
    ...(exact && precision !== undefined && { precision }),
    ...(exact && scale !== undefined && { scale }),
  };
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
