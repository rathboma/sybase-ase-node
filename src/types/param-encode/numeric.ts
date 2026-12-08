// Numbers as parameters (02 §3.2-3.5, §3.8): the integer, float, bit,
// numeric/decimal and money types.

import { AseError } from '../../errors.ts';
import { ByteWriter } from '../../protocol/bytes/byte-writer.ts';
import { DataType, type TypeInfo } from '../datatypes.ts';
import {
  type Decimal,
  digitCount,
  isDecimalLiteral,
  numberToDecimal,
  parseDecimal,
  rescale,
} from '../decimal.ts';
import { MONEY_SCALE, writeMoney, writeShortMoney } from '../money.ts';
import { MAX_PRECISION, numericLength, writeNumeric } from '../numeric.ts';
import { expected, type TypeEncoder, type TypeEncoders } from './common.ts';

// Integers --------------------------------------------------------------

/** The integer types: what each goes as, and the range it holds. */
export type IntegerTypeName =
  | 'tinyint'
  | 'smallint'
  | 'int'
  | 'bigint'
  | 'unsigned smallint'
  | 'unsigned int'
  | 'unsigned bigint';

/** An integer type on the wire: INTN or UINTN of `size` bytes, holding `min` to `max`. */
export interface IntegerFormat {
  readonly dataType: number;
  readonly size: 1 | 2 | 4 | 8;
  readonly min: bigint;
  readonly max: bigint;
}

/**
 * Every integer type as it goes: never INT1/SINT1 or the fixed types,
 * whose NULL can't be sent. INTN(1) is unsigned (02 §3.2). The one table
 * of their ranges, for single values and batches alike.
 */
export const INTEGER_FORMATS: { readonly [K in IntegerTypeName]: IntegerFormat } = {
  tinyint: { dataType: DataType.INTN, size: 1, min: 0n, max: 255n },
  smallint: { dataType: DataType.INTN, size: 2, min: -(2n ** 15n), max: 2n ** 15n - 1n },
  int: { dataType: DataType.INTN, size: 4, min: -(2n ** 31n), max: 2n ** 31n - 1n },
  bigint: { dataType: DataType.INTN, size: 8, min: -(2n ** 63n), max: 2n ** 63n - 1n },
  'unsigned smallint': { dataType: DataType.UINTN, size: 2, min: 0n, max: 2n ** 16n - 1n },
  'unsigned int': { dataType: DataType.UINTN, size: 4, min: 0n, max: 2n ** 32n - 1n },
  'unsigned bigint': { dataType: DataType.UINTN, size: 8, min: 0n, max: 2n ** 64n - 1n },
};

/** The integer type a format is, or `undefined` for one that isn't INTN or UINTN of an integer type's size. */
export function integerTypeOf(info: TypeInfo): IntegerTypeName | undefined {
  for (const [name, format] of Object.entries(INTEGER_FORMATS)) {
    if (format.dataType === info.dataType && format.size === info.length) {
      return name as IntegerTypeName;
    }
  }
  return undefined;
}

/** An integer type, as {@link INTEGER_FORMATS} has it. */
function integer(name: IntegerTypeName): TypeEncoder {
  const { dataType, size, min, max } = INTEGER_FORMATS[name];
  const info: TypeInfo = { dataType, length: size };
  const signed = min < 0n;
  return (value, type, ctx) => {
    if (value === null) return { info, data: null };
    const n = toInteger(value, type.type);
    if (n < min || n > max) {
      throw new AseError('EPARAM', `${n} is out of ${type.type}'s range, ${min} to ${max}`);
    }
    const w = new ByteWriter(ctx.byteOrder, 8);
    if (size === 1) w.u8(Number(n));
    else if (size === 2) signed ? w.i16(Number(n)) : w.u16(Number(n));
    else if (size === 4) signed ? w.i32(Number(n)) : w.u32(Number(n));
    else signed ? w.i64(n) : w.u64(n);
    return { info, data: w.toBuffer() };
  };
}

/** An integer number, a bigint, or a string of decimal digits with an optional sign. */
function toInteger(value: unknown, type: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^[+-]?\d+$/.test(value)) return BigInt(value);
  throw expected(value, type, 'an integer: a whole number, a bigint or a string of digits');
}

// Floating point --------------------------------------------------------

function float(size: 4 | 8): TypeEncoder {
  const info: TypeInfo = { dataType: DataType.FLTN, length: size };
  return (value, type, ctx) => {
    if (value === null) return { info, data: null };
    let n: number | undefined;
    if (typeof value === 'number') n = value;
    else if (typeof value === 'bigint') n = Number(value);
    else if (typeof value === 'string' && isDecimalLiteral(value)) n = Number(value);
    if (n === undefined) throw expected(value, type.type, 'a number or a numeric string');
    // ASE refuses NaN and ±Infinity with error 3622 (02 §3.3); a real
    // overflows to Infinity.
    if (!Number.isFinite(size === 4 ? Math.fround(n) : n)) {
      throw new AseError(
        'EPARAM',
        `${n} is out of ${type.type}'s range: ASE has no NaN or infinity`,
      );
    }
    const w = new ByteWriter(ctx.byteOrder, 8);
    return { info, data: (size === 4 ? w.f32(n) : w.f64(n)).toBuffer() };
  };
}

// BIT -------------------------------------------------------------------

const bit: TypeEncoder = (value, type) => {
  // BIT has no NULL; INTN(1), which ASE converts, has (02 §3.4).
  if (value === null) return { info: { dataType: DataType.INTN, length: 1 }, data: null };
  if (typeof value === 'boolean' || value === 0 || value === 1) {
    return { info: { dataType: DataType.BIT }, data: Uint8Array.of(value ? 1 : 0) };
  }
  throw expected(value, type.type, 'a boolean, 0 or 1');
};

// Exact numerics --------------------------------------------------------

/** A number, bigint or decimal string as an exact decimal. A number is the decimal it prints as. */
function toDecimal(value: unknown, type: string): Decimal {
  let decimal: Decimal | undefined;
  if (typeof value === 'bigint') {
    decimal = { negative: value < 0n, magnitude: value < 0n ? -value : value, scale: 0 };
  } else if (typeof value === 'number') {
    decimal = numberToDecimal(value);
    if (decimal === undefined) {
      throw new AseError(
        'EPARAM',
        `${value} is out of ${type}'s range: ASE has no NaN or infinity`,
      );
    }
  } else if (typeof value === 'string') {
    decimal = parseDecimal(value);
  }
  if (decimal === undefined) throw expected(value, type, 'a number, a bigint or a decimal string');
  return decimal;
}

/**
 * NUMERIC or DECIMAL at the type's precision and scale, or the value's own
 * (02 §3.8): rounded half away from zero to the scale, refused when its
 * whole part has more digits than the precision leaves. The length is
 * the one ASE sends for the precision, in the format and the data alike,
 * so the two agree.
 */
function exact(dataType: number): TypeEncoder {
  return (value, type, ctx) => {
    if (value === null) {
      const precision = type.precision ?? MAX_PRECISION;
      const scale = type.scale ?? 0;
      const info = { dataType, length: numericLength(precision), precision, scale };
      return { info, data: null };
    }
    let decimal = toDecimal(value, type.type);
    // numeric(p) is numeric(p, 0), as in SQL; with neither, the value's own.
    const scale = type.scale ?? (type.precision === undefined ? decimal.scale : 0);
    if (scale > MAX_PRECISION) {
      throw new AseError(
        'EPARAM',
        `${format(decimal)} has ${scale} digits after the point: ${type.type} holds at most ${MAX_PRECISION}`,
      );
    }
    decimal = rescale(decimal, scale);
    const digits = digitCount(decimal.magnitude);
    const precision = type.precision ?? Math.max(digits, scale, 1);
    if (precision > MAX_PRECISION || (decimal.magnitude !== 0n && digits > precision)) {
      const declared = type.precision === undefined ? '' : `(${precision}, ${scale})`;
      throw new AseError(
        'EPARAM',
        `${format(decimal)} has too many digits for ${type.type}${declared}, which holds ${Math.min(precision, MAX_PRECISION)}`,
      );
    }
    const length = numericLength(precision);
    const w = new ByteWriter(ctx.byteOrder, length);
    writeNumeric(w, decimal.negative, decimal.magnitude, length);
    return { info: { dataType, length, precision, scale }, data: w.toBuffer() };
  };
}

/** money is an int64 of 1/10 000 units, smallmoney an int32 (02 §3.5). */
const MONEY_RANGE = INTEGER_FORMATS.bigint;
const SMALLMONEY_RANGE = INTEGER_FORMATS.int;

/** MONEYN of 8 (money) or 4 (smallmoney) bytes: the value × 10 000, rounded half away from zero as ASE rounds it (LIVE). */
function money(size: 4 | 8): TypeEncoder {
  const info: TypeInfo = { dataType: DataType.MONEYN, length: size };
  const { min, max } = size === 8 ? MONEY_RANGE : SMALLMONEY_RANGE;
  return (value, type, ctx) => {
    if (value === null) return { info, data: null };
    const decimal = rescale(toDecimal(value, type.type), MONEY_SCALE);
    const units = decimal.negative ? -decimal.magnitude : decimal.magnitude;
    if (units < min || units > max) {
      throw new AseError(
        'EPARAM',
        `${format(decimal)} is out of ${type.type}'s range, ${format(fromUnits(min))} to ${format(fromUnits(max))}`,
      );
    }
    const w = new ByteWriter(ctx.byteOrder, 8);
    if (size === 8) writeMoney(w, units);
    else writeShortMoney(w, units);
    return { info, data: w.toBuffer() };
  };
}

function fromUnits(units: bigint): Decimal {
  return { negative: units < 0n, magnitude: units < 0n ? -units : units, scale: MONEY_SCALE };
}

function format({ negative, magnitude, scale }: Decimal): string {
  const digits = magnitude.toString().padStart(scale + 1, '0');
  const point = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return negative ? `-${point}` : point;
}

/** The numeric types' encoders, by type. */
export const NUMERIC_ENCODERS: TypeEncoders<
  'bit' | IntegerTypeName | 'real' | 'float' | 'numeric' | 'decimal' | 'money' | 'smallmoney'
> = {
  bit,
  tinyint: integer('tinyint'),
  smallint: integer('smallint'),
  int: integer('int'),
  bigint: integer('bigint'),
  'unsigned smallint': integer('unsigned smallint'),
  'unsigned int': integer('unsigned int'),
  'unsigned bigint': integer('unsigned bigint'),
  real: float(4),
  float: float(8),
  numeric: exact(DataType.NUMN),
  decimal: exact(DataType.DECN),
  money: money(8),
  smallmoney: money(4),
};
