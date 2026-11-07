// Integers and BIT (docs/protocol/02-datatypes.md §3.2, §3.4): every one in
// the session byte order. A 1-byte integer is unsigned (tinyint, 0-255),
// but for SINT1, which ASE never sends; an 8-byte one is a `bigint`, which
// a JS number can't hold exactly, unless `types.bigint` asks for a string
// or a number. The unsigned types (UINT2/4/8, UINTN) are ASE's `unsigned
// smallint/int/bigint`.

import { AseError } from '../errors.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';
import type { BigintMode } from './type-options.ts';

/** A 64-bit integer as `mode` says: as it is, its decimal string, or the nearest number. */
export function int64Value(value: bigint, mode: BigintMode): bigint | string | number {
  switch (mode) {
    case 'bigint':
      return value;
    case 'string':
      return value.toString();
    case 'number':
      return Number(value);
  }
}

export const readInt1 = (reader: ByteReader): number => reader.u8();
export const readSInt1 = (reader: ByteReader): number => reader.i8();
export const readInt2 = (reader: ByteReader): number => reader.i16();
export const readInt4 = (reader: ByteReader): number => reader.i32();
export const readUInt2 = (reader: ByteReader): number => reader.u16();
export const readUInt4 = (reader: ByteReader): number => reader.u32();

export const readInt8 = (reader: ByteReader, mode: BigintMode): bigint | string | number =>
  int64Value(reader.i64(), mode);

export const readUInt8 = (reader: ByteReader, mode: BigintMode): bigint | string | number =>
  int64Value(reader.u64(), mode);

/** INTN: 1 (unsigned), 2, 4 or 8 bytes, whatever the value's length says. */
export function readIntN(
  reader: ByteReader,
  length: number,
  mode: BigintMode,
): number | bigint | string {
  switch (length) {
    case 1:
      return reader.u8();
    case 2:
      return reader.i16();
    case 4:
      return reader.i32();
    case 8:
      return readInt8(reader, mode);
    default:
      throw new AseError('EPROTOCOL', `an INTN value can't be ${length} bytes long`);
  }
}

/**
 * UINTN: 2, 4 or 8 bytes, or 1, which the spec allows though ASE has no
 * unsigned tinyint (02 §3.2).
 */
export function readUIntN(
  reader: ByteReader,
  length: number,
  mode: BigintMode,
): number | bigint | string {
  switch (length) {
    case 1:
      return reader.u8();
    case 2:
      return reader.u16();
    case 4:
      return reader.u32();
    case 8:
      return readUInt8(reader, mode);
    default:
      throw new AseError('EPROTOCOL', `a UINTN value can't be ${length} bytes long`);
  }
}

/** BIT: any nonzero byte is true, as AdoNetCore reads it (02 §3.4). */
export const readBit = (reader: ByteReader): boolean => reader.u8() !== 0;
