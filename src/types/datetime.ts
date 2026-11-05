// The date and time types (docs/protocol/02-datatypes.md §3.6-3.7):
// DATETIME, SMALLDATETIME, DATE, TIME and their "N" forms, BIGDATETIMEN
// and BIGTIMEN. ASE's values are wall-clock times with no offset; they
// decode to the Date whose UTC fields are that wall-clock time (§4, "utc"
// mode). A time of day is a Date on 1900-01-01, ASE's day 0, so a value
// decodes the same whether it came natively or downgraded to DATETIMN
// (a time downgrades to day 0 plus its ticks, 02 §3.6). A Date holds
// milliseconds, so BIGDATETIME and BIGTIME lose their microseconds here
// (M4.2's string mode keeps them).
//
// Dates are built from a day count, not with Date.UTC, which maps years
// 0-99 to 1900-1999.

import { AseError } from '../errors.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';

/** Days from 1900-01-01, ASE's day 0, to 1970-01-01. */
const UNIX_EPOCH_DAY = 25_567;
const MS_PER_DAY = 86_400_000;
const MS_PER_MINUTE = 60_000;

/**
 * Days from 0000-01-01, BIGDATETIME's day 0 in the proleptic Gregorian
 * calendar (year 0 is a leap year), to 1900-01-01 (02 §3.7).
 */
const BIG_DATETIME_EPOCH_DAY = 693_961;
const US_PER_DAY = 86_400_000_000n;
const US_PER_MS = 1000;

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

/** DATE: `i32` days since 1900-01-01, at midnight. */
export const readDate = (reader: ByteReader): Date => toDate(reader.i32(), 0);

/** TIME: `i32` ticks of 1/300 s since midnight, on 1900-01-01. */
export const readTime = (reader: ByteReader): Date => toDate(0, ticksToMs(reader.i32()));

/** DATEN: 4 bytes, a DATE. */
export function readDateN(reader: ByteReader, length: number): Date {
  if (length !== 4) throw new AseError('EPROTOCOL', `a DATEN value can't be ${length} bytes long`);
  return readDate(reader);
}

/** TIMEN: 4 bytes, a TIME. */
export function readTimeN(reader: ByteReader, length: number): Date {
  if (length !== 4) throw new AseError('EPROTOCOL', `a TIMEN value can't be ${length} bytes long`);
  return readTime(reader);
}

/**
 * BIGDATETIMEN: a `u64` count of microseconds since 0000-01-01 00:00 in
 * the proleptic Gregorian calendar, truncated to milliseconds.
 */
export function readBigDateTime(reader: ByteReader, length: number): Date {
  if (length !== 8) {
    throw new AseError('EPROTOCOL', `a BIGDATETIMEN value can't be ${length} bytes long`);
  }
  const us = reader.u64();
  const days = Number(us / US_PER_DAY) - BIG_DATETIME_EPOCH_DAY;
  return toDate(days, Math.floor(Number(us % US_PER_DAY) / US_PER_MS));
}

/** BIGTIMEN: a `u64` count of microseconds since midnight, on 1900-01-01, truncated to milliseconds. */
export function readBigTime(reader: ByteReader, length: number): Date {
  if (length !== 8) {
    throw new AseError('EPROTOCOL', `a BIGTIMEN value can't be ${length} bytes long`);
  }
  return toDate(0, Math.floor(Number(reader.u64()) / US_PER_MS));
}
