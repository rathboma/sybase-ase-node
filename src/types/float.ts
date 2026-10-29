// Floating point (docs/protocol/02-datatypes.md §3.3): IEEE-754 in the
// session byte order. A real widens to a JS number exactly, binary noise
// and all (1.1 reads as 1.100000023841858); M4.2 adds a display option.

import { AseError } from '../errors.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';

export const readFlt4 = (reader: ByteReader): number => reader.f32();
export const readFlt8 = (reader: ByteReader): number => reader.f64();

/** FLTN: 4 bytes for a real, 8 for a float. */
export function readFltN(reader: ByteReader, length: number): number {
  switch (length) {
    case 4:
      return reader.f32();
    case 8:
      return reader.f64();
    default:
      throw new AseError('EPROTOCOL', `an FLTN value can't be ${length} bytes long`);
  }
}
