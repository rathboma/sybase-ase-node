// NUMERIC and DECIMAL, NUMN and DECN on the wire (docs/protocol/02-datatypes.md
// §3.8): a sign byte (0 positive, 1 negative), then the magnitude of
// `value × 10^scale` as an unsigned **big-endian** integer, whatever the
// session byte order. The server sends the full length for the precision;
// a shorter magnitude decodes the same.

import { AseError } from '../errors.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';
import { scaledToString } from './decimal.ts';

/** The value as an exact decimal string with `scale` fraction digits. */
export function readNumeric(reader: ByteReader, length: number, scale: number): string {
  const sign = reader.u8();
  if (sign > 1) throw new AseError('EPROTOCOL', `a NUMERIC value can't have sign byte ${sign}`);
  return scaledToString(sign === 1, reader.bigUintBE(length - 1), scale);
}
