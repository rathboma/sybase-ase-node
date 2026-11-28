// NUMERIC and DECIMAL, NUMN and DECN on the wire (docs/protocol/02-datatypes.md
// §3.8): a sign byte (0 positive, 1 negative), then the magnitude of
// `value × 10^scale` as an unsigned **big-endian** integer, whatever the
// session byte order. The server sends the full length for the precision;
// a shorter magnitude decodes the same.

import { AseError } from '../errors.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';
import type { ByteWriter } from '../protocol/bytes/byte-writer.ts';
import { scaledValue } from './decimal.ts';
import type { DecimalMode } from './type-options.ts';

/** The value with `scale` fraction digits: an exact string, or a number when `mode` says. */
export function readNumeric(
  reader: ByteReader,
  length: number,
  scale: number,
  mode: DecimalMode,
): string | number {
  const sign = reader.u8();
  if (sign > 1) throw new AseError('EPROTOCOL', `a NUMERIC value can't have sign byte ${sign}`);
  // Up to 6 bytes (48 bits) the magnitude is an exact number, which is
  // much cheaper to build than a bigint: numeric(14) and narrower.
  const bytes = length - 1;
  const magnitude = bytes <= 6 ? reader.uintBE(bytes) : reader.bigUintBE(bytes);
  return scaledValue(sign === 1, magnitude, scale, mode);
}

/** ASE's largest precision for numeric and decimal (02 §3.8). */
export const MAX_PRECISION = 38;

/**
 * How many bytes ASE sends for a NUMERIC of each precision, sign byte
 * included (02 §3.8): 1 + the fewest bytes whose range covers `10^p - 1`.
 * Computed exactly, as the float `ceil(p·log2(10)/8)` would risk an
 * off-by-one at a boundary.
 */
const LENGTHS: readonly number[] = Array.from({ length: MAX_PRECISION + 1 }, (_, p) => {
  let bytes = 1;
  while (256n ** BigInt(bytes) < 10n ** BigInt(p)) bytes++;
  return 1 + bytes;
});

/** The length ASE gives a NUMERIC of `precision` (1-38) digits, sign byte included: 2 to 17. */
export function numericLength(precision: number): number {
  const length = LENGTHS[precision];
  if (length === undefined || precision < 1) {
    throw new RangeError(`a numeric's precision is 1 to ${MAX_PRECISION}, not ${precision}`);
  }
  return length;
}

/**
 * The data of a NUMERIC value, without its length prefix: the sign byte (1
 * when negative), then the magnitude big-endian in `length - 1` bytes,
 * left-padded with zeros, whatever the session byte order.
 */
export function writeNumeric(
  writer: ByteWriter,
  negative: boolean,
  magnitude: bigint,
  length: number,
): void {
  writer.u8(negative ? 1 : 0).bigUintBE(magnitude, length - 1);
}
