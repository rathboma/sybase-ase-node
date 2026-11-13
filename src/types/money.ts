// MONEY, SMALLMONEY and MONEYN (docs/protocol/02-datatypes.md §3.5): the
// value × 10 000 as a signed integer. MONEY's 64 bits come as two halves,
// the high one (signed) first, each in the session byte order. Scaled, a
// money value exceeds 2⁵³, so it decodes to an exact string, unless
// `types.decimal` asks for a number.

import { AseError } from '../errors.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';
import type { ByteWriter } from '../protocol/bytes/byte-writer.ts';
import { scaledValue } from './decimal.ts';
import type { DecimalMode } from './type-options.ts';

export const MONEY_SCALE = 4;

function moneyValue(units: bigint, mode: DecimalMode): string | number {
  return scaledValue(units < 0n, units < 0n ? -units : units, MONEY_SCALE, mode);
}

export function readMoney(reader: ByteReader, mode: DecimalMode): string | number {
  const high = BigInt(reader.i32());
  const low = BigInt(reader.u32());
  return moneyValue((high << 32n) | low, mode);
}

export const readShortMoney = (reader: ByteReader, mode: DecimalMode): string | number =>
  moneyValue(BigInt(reader.i32()), mode);

/** MONEYN: 4 bytes for a smallmoney, 8 for a money. */
export function readMoneyN(reader: ByteReader, length: number, mode: DecimalMode): string | number {
  switch (length) {
    case 4:
      return readShortMoney(reader, mode);
    case 8:
      return readMoney(reader, mode);
    default:
      throw new AseError('EPROTOCOL', `a MONEYN value can't be ${length} bytes long`);
  }
}

/** Writes MONEY: `units` (the value × 10 000, a signed 64-bit integer) as its high half, then its low half. */
export function writeMoney(writer: ByteWriter, units: bigint): void {
  writer.i32(Number(BigInt.asIntN(32, units >> 32n))).u32(Number(BigInt.asUintN(32, units)));
}

/** Writes SMALLMONEY: `units` (the value × 10 000) as a signed 32-bit integer. */
export function writeShortMoney(writer: ByteWriter, units: bigint): void {
  writer.i32(Number(units));
}
