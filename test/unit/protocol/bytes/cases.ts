// Byte-exact cases shared by the ByteReader and ByteWriter tests. Each value
// is given in little-endian hex; the big-endian bytes are the reverse. The
// rows marked "02 §3.1" are the live samples from docs/protocol/02 §3.1.

import type { ByteOrder } from '../../../../src/protocol/bytes/byte-reader.ts';
import type { ByteWriter } from '../../../../src/protocol/bytes/byte-writer.ts';

export const ORDERS: readonly ByteOrder[] = ['le', 'be'];

export type FixedMethod =
  | 'u8'
  | 'i8'
  | 'u16'
  | 'i16'
  | 'u32'
  | 'i32'
  | 'u64'
  | 'i64'
  | 'f32'
  | 'f64';

export interface FixedCase {
  method: FixedMethod;
  value: number | bigint;
  le: string;
}

export const FIXED_CASES: readonly FixedCase[] = [
  { method: 'u8', value: 0, le: '00' },
  { method: 'u8', value: 0x7f, le: '7f' },
  { method: 'u8', value: 255, le: 'ff' },
  { method: 'i8', value: 0, le: '00' },
  { method: 'i8', value: 127, le: '7f' },
  { method: 'i8', value: -1, le: 'ff' },
  { method: 'i8', value: -128, le: '80' },
  { method: 'u16', value: 0, le: '0000' },
  { method: 'u16', value: 0x0102, le: '0201' },
  { method: 'u16', value: 0xffff, le: 'ffff' },
  { method: 'i16', value: 0x0102, le: '0201' },
  { method: 'i16', value: 32767, le: 'ff7f' },
  { method: 'i16', value: -1, le: 'ffff' },
  { method: 'i16', value: -32768, le: '0080' },
  { method: 'u32', value: 0, le: '00000000' },
  { method: 'u32', value: 16909060, le: '04030201' }, // 02 §3.1
  { method: 'u32', value: 0xffffffff, le: 'ffffffff' },
  { method: 'i32', value: 16909060, le: '04030201' }, // 02 §3.1
  { method: 'i32', value: 2147483647, le: 'ffffff7f' },
  { method: 'i32', value: -1, le: 'ffffffff' },
  { method: 'i32', value: -2147483648, le: '00000080' },
  { method: 'u64', value: 0n, le: '0000000000000000' },
  { method: 'u64', value: 0x0102030405060708n, le: '0807060504030201' }, // 02 §3.1
  { method: 'u64', value: 2n ** 53n + 1n, le: '0100000000002000' },
  { method: 'u64', value: 2n ** 63n, le: '0000000000000080' },
  { method: 'u64', value: 2n ** 64n - 1n, le: 'ffffffffffffffff' },
  { method: 'i64', value: 0x0102030405060708n, le: '0807060504030201' },
  { method: 'i64', value: -(2n ** 53n) - 1n, le: 'ffffffffffffdfff' },
  { method: 'i64', value: 2n ** 63n - 1n, le: 'ffffffffffffff7f' },
  { method: 'i64', value: -1n, le: 'ffffffffffffffff' },
  { method: 'i64', value: -(2n ** 63n), le: '0000000000000080' },
  { method: 'f32', value: 1.5, le: '0000c03f' }, // 02 §3.1
  { method: 'f32', value: 0, le: '00000000' },
  { method: 'f32', value: -0, le: '00000080' },
  { method: 'f32', value: Number.POSITIVE_INFINITY, le: '0000807f' },
  { method: 'f32', value: Number.NEGATIVE_INFINITY, le: '000080ff' },
  { method: 'f32', value: Number.NaN, le: '0000c07f' },
  { method: 'f32', value: 3.4028234663852886e38, le: 'ffff7f7f' }, // max float32
  { method: 'f32', value: 1.401298464324817e-45, le: '01000000' }, // min subnormal float32
  { method: 'f32', value: Math.fround(-1.1), le: 'cdcc8cbf' },
  { method: 'f64', value: 1.5, le: '000000000000f83f' },
  { method: 'f64', value: 0, le: '0000000000000000' },
  { method: 'f64', value: -0, le: '0000000000000080' },
  { method: 'f64', value: Number.POSITIVE_INFINITY, le: '000000000000f07f' },
  { method: 'f64', value: Number.NEGATIVE_INFINITY, le: '000000000000f0ff' },
  { method: 'f64', value: Number.NaN, le: '000000000000f87f' },
  { method: 'f64', value: Number.MAX_VALUE, le: 'ffffffffffffef7f' },
  { method: 'f64', value: Number.MIN_VALUE, le: '0100000000000000' },
  { method: 'f64', value: -1.1, le: '9a9999999999f1bf' },
];

/** The case's bytes in `order`. */
export function caseBytes(c: FixedCase, order: ByteOrder): Buffer {
  const bytes = Buffer.from(c.le, 'hex');
  return order === 'le' ? bytes : bytes.reverse();
}

/** Calls `writer[method](value)`; the methods take a number or a bigint by method. */
export function writeFixed(writer: ByteWriter, method: FixedMethod, value: number | bigint): void {
  (writer[method] as (value: number | bigint) => ByteWriter).call(writer, value);
}

export function caseName(c: FixedCase): string {
  return `${c.method}(${Object.is(c.value, -0) ? '-0' : String(c.value)})`;
}
