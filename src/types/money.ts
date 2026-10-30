// MONEY, SMALLMONEY and MONEYN (docs/protocol/02-datatypes.md §3.5): the
// value × 10 000 as a signed integer. MONEY's 64 bits come as two halves,
// the high one (signed) first, each in the session byte order. Scaled, a
// money value exceeds 2⁵³, so it decodes to an exact string.

import { AseError } from '../errors.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';
import { scaledToString } from './decimal.ts';

const MONEY_SCALE = 4;

function moneyString(units: bigint): string {
  return scaledToString(units < 0n, units < 0n ? -units : units, MONEY_SCALE);
}

export function readMoney(reader: ByteReader): string {
  const high = BigInt(reader.i32());
  const low = BigInt(reader.u32());
  return moneyString((high << 32n) | low);
}

export const readShortMoney = (reader: ByteReader): string => moneyString(BigInt(reader.i32()));

/** MONEYN: 4 bytes for a smallmoney, 8 for a money. */
export function readMoneyN(reader: ByteReader, length: number): string {
  switch (length) {
    case 4:
      return readShortMoney(reader);
    case 8:
      return readMoney(reader);
    default:
      throw new AseError('EPROTOCOL', `a MONEYN value can't be ${length} bytes long`);
  }
}
