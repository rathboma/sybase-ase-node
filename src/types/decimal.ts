// Exact decimal strings for the scaled integers NUMERIC, DECIMAL and MONEY
// carry (docs/protocol/02-datatypes.md §4): `-123.4500`, every scale digit
// kept, no exponent, no `-0`; or, when `types.decimal` asks, the nearest
// number.

import type { DecimalMode } from './type-options.ts';

/** The decimal string of `magnitude × 10^-scale`, negative when `negative` and not zero. */
export function scaledToString(negative: boolean, magnitude: bigint, scale: number): string {
  const sign = negative && magnitude !== 0n ? '-' : '';
  const digits = magnitude.toString();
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
  magnitude: bigint,
  scale: number,
  mode: DecimalMode,
): string | number {
  const exact = scaledToString(negative, magnitude, scale);
  return mode === 'string' ? exact : Number(exact);
}
