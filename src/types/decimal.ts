// Exact decimal strings for the scaled integers NUMERIC, DECIMAL and MONEY
// carry (docs/protocol/02-datatypes.md §4): `-123.4500`, every scale digit
// kept, no exponent, no `-0`; or, when `types.decimal` asks, the nearest
// number.

import type { DecimalMode } from './type-options.ts';

/** The decimal string of `magnitude × 10^-scale` (a bigint, or a safe integer), negative when `negative` and not zero. */
export function scaledToString(
  negative: boolean,
  magnitude: bigint | number,
  scale: number,
): string {
  // A number magnitude is a safe integer, so it prints without an exponent.
  const digits = magnitude.toString();
  const sign = negative && digits !== '0' ? '-' : '';
  if (scale === 0) return sign + digits;
  const padded = digits.padStart(scale + 1, '0');
  return `${sign}${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
}

/**
 * `magnitude × 10^-scale`, negative when `negative`, as `mode` says: the
 * exact string, or the number nearest to it (`Number` of the string rounds
 * correctly, which dividing two numbers wouldn't).
 */
export function scaledValue(
  negative: boolean,
  magnitude: bigint | number,
  scale: number,
  mode: DecimalMode,
): string | number {
  const exact = scaledToString(negative, magnitude, scale);
  return mode === 'string' ? exact : Number(exact);
}

/** An exact decimal: `magnitude × 10^-scale`, negative when `negative` (never a negative 0). */
export interface Decimal {
  readonly negative: boolean;
  readonly magnitude: bigint;
  readonly scale: number;
}

/**
 * A decimal literal: an optional sign, digits with an optional point (at
 * least one digit), and an optional exponent, as `String(number)` writes
 * them (`1e+21`, `1.5e-7`). No spaces, no `_`, no hex.
 */
const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

/** Whether `text` is a decimal literal, whatever its exponent (a float takes `1e-400`, as 0). */
export function isDecimalLiteral(text: string): boolean {
  const match = DECIMAL.exec(text);
  return match !== null && (match[2] !== '' || (match[3] ?? '') !== '');
}

/**
 * The most digits a decimal may shift by its exponent: far beyond ASE's 38
 * digits, so nothing that could fit is refused, and nothing absurd
 * (`1e1000000`) builds a huge integer before being refused.
 */
const MAX_EXPONENT = 400;

/**
 * The exact value of a decimal literal, keeping the scale it was written
 * with (`1.50` has scale 2), or `undefined` when `text` isn't one. A
 * positive exponent makes the scale smaller, down to 0.
 */
export function parseDecimal(text: string): Decimal | undefined {
  const match = DECIMAL.exec(text);
  if (match === null) return undefined;
  const [, sign = '', whole = '', fraction = '', exponentText] = match;
  if (whole === '' && fraction === '') return undefined;
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  if (Math.abs(exponent) > MAX_EXPONENT) return undefined;
  let magnitude = BigInt(whole + fraction);
  let scale = fraction.length - exponent;
  if (scale < 0) {
    magnitude *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { negative: sign === '-' && magnitude !== 0n, magnitude, scale };
}

/**
 * The exact decimal a number prints as (`String(0.1)` is `0.1`): its
 * shortest round-trip form, which is what the number was written as.
 * `undefined` for NaN and ±Infinity.
 */
export function numberToDecimal(value: number): Decimal | undefined {
  return Number.isFinite(value) ? parseDecimal(String(value)) : undefined;
}

/**
 * `value` at `scale`: more fraction digits are rounded half away from zero,
 * as ASE rounds a string or float converted to numeric, and a money value
 * (LIVE: `1.23455` → `1.2346`, `-1.23455` → `-1.2346`); fewer are padded.
 */
export function rescale(value: Decimal, scale: number): Decimal {
  if (scale >= value.scale) {
    return { ...value, magnitude: value.magnitude * 10n ** BigInt(scale - value.scale), scale };
  }
  const divisor = 10n ** BigInt(value.scale - scale);
  let magnitude = value.magnitude / divisor;
  if ((value.magnitude % divisor) * 2n >= divisor) magnitude += 1n;
  return { negative: value.negative && magnitude !== 0n, magnitude, scale };
}

/** How many digits `magnitude` has: 1 for 0. */
export function digitCount(magnitude: bigint): number {
  return magnitude.toString().length;
}
