// The date and time types (docs/protocol/02-datatypes.md §3.6-3.7):
// DATETIME, SMALLDATETIME, DATE, TIME and their "N" forms, BIGDATETIMEN
// and BIGTIMEN. ASE's values are wall-clock times with no offset. By
// default (`types.dateTime: 'string'`, D29) they decode to strings of that
// wall-clock time to the type's precision: `2026-10-12 13:14:15.996` for a
// datetime, `13:14:15.123456` for a bigtime. With `'date'`, to the Date
// whose UTC fields (`types.timeZone: 'utc'`) or local fields (`'local'`)
// are that time; a time of day is a Date on 1900-01-01, ASE's day 0, so a
// value decodes the same whether it came natively or downgraded to
// DATETIMN (a time downgrades to day 0 plus its ticks, 02 §3.6), and
// BIGDATETIME and BIGTIME lose their microseconds.
//
// The strings follow the wire type: under the driver's capabilities every
// date and time type arrives as itself (02 §6), but a server that sent a
// date as DATETIMN would give a datetime's string.
//
// Days are counted from 1970-01-01 here, and turned into a calendar date
// by arithmetic, not with Date.UTC, which maps years 0-99 to 1900-1999.

import { AseError } from '../errors.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';
import type { TimeZoneMode, TypeMapping } from './type-options.ts';

/** A date or time value: a string or a Date, as `types.dateTime` says. */
export type DateTimeValue = string | Date;

/** Days from 1900-01-01, ASE's day 0, to 1970-01-01. */
export const UNIX_EPOCH_DAY = 25_567;
/** 1900-01-01 counted from 1970-01-01: the day a time of day is on. */
const DAY_ZERO = -UNIX_EPOCH_DAY;

/**
 * Days from 0000-01-01, BIGDATETIME's day 0 in the proleptic Gregorian
 * calendar (year 0 is a leap year), to 1970-01-01 (02 §3.7).
 */
export const BIG_DATETIME_UNIX_DAY = 719_528;

const MS_PER_DAY = 86_400_000;
const US_PER_MS = 1000;
const US_PER_SECOND = 1_000_000;
export const US_PER_MINUTE = 60_000_000;
const US_PER_DAY = 86_400_000_000n;
/** Microseconds in a day, as a number: 8.64e10 is well inside 2^53. */
export const US_PER_DAY_NUMBER = 86_400_000_000;
/** Ticks of 1/300 s in a second. */
const TICKS_PER_SECOND = 300;

/** How many fraction digits a type's string has: its precision. */
type Digits = 0 | 3 | 6;

/**
 * The milliseconds of a count of 1/300 s ticks: `floor(ticks·10/3)`, which
 * matches ASE's own rendering for all 300 ticks of a second (LIVE).
 */
export function ticksToMs(ticks: number): number {
  return Math.floor((ticks * 10) / 3);
}

/**
 * The proleptic Gregorian year, month (1-12) and day of a count of days
 * since 1970-01-01, by the days-to-civil method of Howard Hinnant's
 * "chrono-Compatible Low-Level Date Algorithms": shift the epoch to
 * 0000-03-01, so that the leap day ends the year, then split the count
 * into 400-year eras, years of the era and days of the year.
 */
export function civilDate(days: number): [year: number, month: number, day: number] {
  const shifted = days + 719_468;
  const era = Math.floor(shifted / 146_097);
  const dayOfEra = shifted - era * 146_097;
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1460) +
      Math.floor(dayOfEra / 36_524) -
      Math.floor(dayOfEra / 146_096)) /
      365,
  );
  const dayOfYear =
    dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  // Months from March, 0-11.
  const m = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * m + 2) / 5) + 1;
  const month = m < 10 ? m + 3 : m - 9;
  return [era * 400 + yearOfEra + (month <= 2 ? 1 : 0), month, day];
}

/**
 * Days since 1970-01-01 of a proleptic Gregorian date, month 1-12: the
 * inverse of {@link civilDate}, by Hinnant's days-from-civil method (the
 * same shifted epoch and 400-year eras).
 */
export function civilDays(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  // Months from March, 0-11.
  const m = month > 2 ? month - 3 : month + 9;
  const dayOfYear = Math.floor((153 * m + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
}

/**
 * The ticks of 1/300 s since midnight of a time of day in microseconds, as
 * ASE converts a string or a bigdatetime to datetime (LIVE): cut to the
 * millisecond, then rounded half up to a tick, but never past the
 * second's last tick, so `.999` is `.996` and never the next second
 * (`.001` → `.000`, `.002` → `.003`, `.005` → `.006`). Every millisecond
 * {@link ticksToMs} gives comes back as its own tick.
 */
export function ticksOfDay(us: number): number {
  const ms = Math.floor(us / US_PER_MS);
  const second = Math.floor(ms / 1000);
  const ticks = Math.min(TICKS_PER_SECOND - 1, Math.round(((ms - second * 1000) * 3) / 10));
  return second * TICKS_PER_SECOND + ticks;
}

/** A wall-clock time with no time zone: days since 1970-01-01 and microseconds since midnight. */
export interface WallClock {
  readonly days: number;
  readonly us: number;
}

/**
 * The wall-clock time of a Date: its UTC fields (`utc`) or its local
 * fields (`local`), the same reading the decoders give a Date (D33).
 * `undefined` for an invalid Date.
 */
export function wallClockOf(date: Date, timeZone: TimeZoneMode): WallClock | undefined {
  const time = date.getTime();
  if (Number.isNaN(time)) return undefined;
  if (timeZone === 'utc') {
    const days = Math.floor(time / MS_PER_DAY);
    return { days, us: (time - days * MS_PER_DAY) * US_PER_MS };
  }
  const days = civilDays(date.getFullYear(), date.getMonth() + 1, date.getDate());
  const ms =
    ((date.getHours() * 60 + date.getMinutes()) * 60 + date.getSeconds()) * 1000 +
    date.getMilliseconds();
  return { days, us: ms * US_PER_MS };
}

/** `HH:MM`, then optionally `:SS` and up to six fraction digits. */
const TIME = '(\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.(\\d{1,6}))?)?';
/** `YYYY-MM-DD`, then optionally a space or `T` and a time: what the decoders write, and ISO 8601 with no offset. */
const DATE_TIME = new RegExp(`^(\\d{4})-(\\d{2})-(\\d{2})(?:[ T]${TIME})?$`);
const TIME_ONLY = new RegExp(`^${TIME}$`);

/** Microseconds since midnight of parsed time fields, or `undefined` when one is out of range. */
function timeOfDay(hours = '0', minutes = '0', seconds = '0', fraction = ''): number | undefined {
  const h = Number(hours);
  const m = Number(minutes);
  const s = Number(seconds);
  if (h > 23 || m > 59 || s > 59) return undefined;
  return ((h * 60 + m) * 60 + s) * US_PER_SECOND + Number(fraction.padEnd(6, '0'));
}

/**
 * The wall-clock time a string names: `YYYY-MM-DD`, optionally followed by
 * a space or `T` and `HH:MM[:SS[.ffffff]]`, the form the decoders give
 * (D29). `undefined` for anything else, a time zone included, or a field
 * out of range (month 13, February 30, hour 24).
 */
export function parseDateTime(text: string): WallClock | undefined {
  const match = DATE_TIME.exec(text);
  if (match === null) return undefined;
  const [, y = '', mo = '', d = '', ...time] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1) return undefined;
  const days = civilDays(year, month, day);
  // A day past the month's end lands in the next month.
  if (civilDate(days)[1] !== month) return undefined;
  const us = timeOfDay(...time);
  return us === undefined ? undefined : { days, us };
}

/** Microseconds since midnight of `HH:MM[:SS[.ffffff]]`, or `undefined`. */
export function parseTime(text: string): number | undefined {
  const match = TIME_ONLY.exec(text);
  return match === null ? undefined : timeOfDay(...match.slice(1));
}

/** `00` to `99`, and `000` to `999`: a value's fields are formatted per row, so they're looked up. */
const PAD2: readonly string[] = Array.from({ length: 100 }, (_, n) => String(n).padStart(2, '0'));
const PAD3: readonly string[] = Array.from({ length: 1000 }, (_, n) => String(n).padStart(3, '0'));

const pad2 = (n: number): string => PAD2[n] ?? String(n);

/**
 * The last date formatted, as the rows of a result often share their day.
 * Plain module state, as the work is pure and synchronous.
 */
let lastDays = Number.NaN;
let lastDate = '';

/** `YYYY-MM-DD` of a count of days since 1970-01-01. */
function formatDate(days: number): string {
  if (days === lastDays) return lastDate;
  const [year, month, day] = civilDate(days);
  lastDate = `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
  lastDays = days;
  return lastDate;
}

/** `HH:MM:SS`, then `.` and `digits` digits of the fraction, of microseconds since midnight. */
function formatTime(us: number, digits: Digits): string {
  const seconds = Math.floor(us / US_PER_SECOND);
  const hms = `${pad2(Math.floor(seconds / 3600))}:${pad2(Math.floor(seconds / 60) % 60)}:${pad2(seconds % 60)}`;
  if (digits === 0) return hms;
  const fraction = us - seconds * US_PER_SECOND;
  if (digits === 3) return `${hms}.${PAD3[Math.floor(fraction / US_PER_MS)]}`;
  return `${hms}.${String(fraction).padStart(digits, '0')}`;
}

/**
 * The Date of a wall-clock time, days since 1970-01-01 and microseconds
 * since midnight, cut to the millisecond: the one whose UTC fields are
 * that time, or its local fields. Local fields are set on a Date at noon,
 * which no daylight-saving change is near, then the time of day as a
 * count of milliseconds, which `setHours` reads as wall-clock time.
 */
function toDate(days: number, us: number, timeZone: TimeZoneMode): Date {
  const ms = Math.floor(us / US_PER_MS);
  if (timeZone === 'utc') return new Date(days * MS_PER_DAY + ms);
  const [year, month, day] = civilDate(days);
  const date = new Date(2000, 0, 1, 12);
  date.setFullYear(year, month - 1, day);
  date.setHours(0, 0, 0, ms);
  return date;
}

function dateTimeValue(
  days: number,
  us: number,
  digits: Digits,
  types: TypeMapping,
): DateTimeValue {
  return types.dateTime === 'string'
    ? `${formatDate(days)} ${formatTime(us, digits)}`
    : toDate(days, us, types.timeZone);
}

function dateValue(days: number, types: TypeMapping): DateTimeValue {
  return types.dateTime === 'string' ? formatDate(days) : toDate(days, 0, types.timeZone);
}

function timeValue(us: number, digits: Digits, types: TypeMapping): DateTimeValue {
  return types.dateTime === 'string'
    ? formatTime(us, digits)
    : toDate(DAY_ZERO, us, types.timeZone);
}

/** DATETIME: `i32` days since 1900-01-01, then `u32` ticks of 1/300 s since midnight. */
export function readDateTime(reader: ByteReader, types: TypeMapping): DateTimeValue {
  const days = reader.i32() - UNIX_EPOCH_DAY;
  return dateTimeValue(days, ticksToMs(reader.u32()) * US_PER_MS, 3, types);
}

/** SMALLDATETIME: `u16` days since 1900-01-01, then `u16` minutes since midnight. */
export function readShortDate(reader: ByteReader, types: TypeMapping): DateTimeValue {
  const days = reader.u16() - UNIX_EPOCH_DAY;
  return dateTimeValue(days, reader.u16() * US_PER_MINUTE, 0, types);
}

/** DATETIMN: the value's length says which (8 datetime, 4 smalldatetime). */
export function readDateTimeN(
  reader: ByteReader,
  length: number,
  types: TypeMapping,
): DateTimeValue {
  switch (length) {
    case 4:
      return readShortDate(reader, types);
    case 8:
      return readDateTime(reader, types);
    default:
      throw new AseError('EPROTOCOL', `a DATETIMN value can't be ${length} bytes long`);
  }
}

/** DATE: `i32` days since 1900-01-01. */
export const readDate = (reader: ByteReader, types: TypeMapping): DateTimeValue =>
  dateValue(reader.i32() - UNIX_EPOCH_DAY, types);

/** TIME: `i32` ticks of 1/300 s since midnight. */
export const readTime = (reader: ByteReader, types: TypeMapping): DateTimeValue =>
  timeValue(ticksToMs(reader.i32()) * US_PER_MS, 3, types);

/** DATEN: 4 bytes, a DATE. */
export function readDateN(reader: ByteReader, length: number, types: TypeMapping): DateTimeValue {
  if (length !== 4) throw new AseError('EPROTOCOL', `a DATEN value can't be ${length} bytes long`);
  return readDate(reader, types);
}

/** TIMEN: 4 bytes, a TIME. */
export function readTimeN(reader: ByteReader, length: number, types: TypeMapping): DateTimeValue {
  if (length !== 4) throw new AseError('EPROTOCOL', `a TIMEN value can't be ${length} bytes long`);
  return readTime(reader, types);
}

/**
 * BIGDATETIMEN: a `u64` count of microseconds since 0000-01-01 00:00 in
 * the proleptic Gregorian calendar.
 */
export function readBigDateTime(
  reader: ByteReader,
  length: number,
  types: TypeMapping,
): DateTimeValue {
  if (length !== 8) {
    throw new AseError('EPROTOCOL', `a BIGDATETIMEN value can't be ${length} bytes long`);
  }
  const us = reader.u64();
  const days = Number(us / US_PER_DAY) - BIG_DATETIME_UNIX_DAY;
  return dateTimeValue(days, Number(us % US_PER_DAY), 6, types);
}

/** BIGTIMEN: a `u64` count of microseconds since midnight. */
export function readBigTime(reader: ByteReader, length: number, types: TypeMapping): DateTimeValue {
  if (length !== 8) {
    throw new AseError('EPROTOCOL', `a BIGTIMEN value can't be ${length} bytes long`);
  }
  return timeValue(Number(reader.u64()), 6, types);
}
