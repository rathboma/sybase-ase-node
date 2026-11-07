// NUMERIC and DECIMAL, NUMN and DECN on the wire (docs/protocol/02-datatypes.md
// §3.8): a sign byte (0 positive, 1 negative), then the magnitude of
// `value × 10^scale` as an unsigned **big-endian** integer, whatever the
// session byte order. The server sends the full length for the precision;
// a shorter magnitude decodes the same.

import { AseError } from '../errors.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';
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
  return scaledValue(sign === 1, reader.bigUintBE(length - 1), scale, mode);
}
