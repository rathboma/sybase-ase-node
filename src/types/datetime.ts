// DATETIME, SMALLDATETIME and DATETIMN (docs/protocol/02-datatypes.md
// §3.6). ASE's values are wall-clock times with no offset; they decode to
// the Date whose UTC fields are that wall-clock time (§4, "utc" mode).
// Dates are built from a day count, not with Date.UTC, which maps years
// 0-99 to 1900-1999.

import { AseError } from '../errors.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';

/** Days from 1900-01-01, ASE's day 0, to 1970-01-01. */
const UNIX_EPOCH_DAY = 25_567;
const MS_PER_DAY = 86_400_000;
const MS_PER_MINUTE = 60_000;

/** Milliseconds since 1970 of a day count since 1900 and a time of day. */
function toDate(days: number, msOfDay: number): Date {
  return new Date((days - UNIX_EPOCH_DAY) * MS_PER_DAY + msOfDay);
}

/**
 * The milliseconds of a count of 1/300 s ticks: `floor(ticks·10/3)`, which
 * matches ASE's own rendering for all 300 ticks of a second (LIVE).
 */
export function ticksToMs(ticks: number): number {
  return Math.floor((ticks * 10) / 3);
}

/** DATETIME: `i32` days since 1900-01-01, then `u32` ticks of 1/300 s since midnight. */
export function readDateTime(reader: ByteReader): Date {
  const days = reader.i32();
  return toDate(days, ticksToMs(reader.u32()));
}

/** SMALLDATETIME: `u16` days since 1900-01-01, then `u16` minutes since midnight. */
export function readShortDate(reader: ByteReader): Date {
  const days = reader.u16();
  return toDate(days, reader.u16() * MS_PER_MINUTE);
}

/** DATETIMN: the value's length says which (8 datetime, 4 smalldatetime). */
export function readDateTimeN(reader: ByteReader, length: number): Date {
  switch (length) {
    case 4:
      return readShortDate(reader);
    case 8:
      return readDateTime(reader);
    default:
      throw new AseError('EPROTOCOL', `a DATETIMN value can't be ${length} bytes long`);
  }
}
