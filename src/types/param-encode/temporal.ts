// Dates and times as parameters (02 §3.6-3.7): datetime, smalldatetime,
// date, time, bigdatetime and bigtime, from a Date or a string.

import { AseError } from '../../errors.ts';
import { ByteWriter } from '../../protocol/bytes/byte-writer.ts';
import { RequestCapability } from '../../protocol/capabilities.ts';
import { DataType, type TypeInfo } from '../datatypes.ts';
import {
  BIG_DATETIME_UNIX_DAY,
  civilDays,
  parseDateTime,
  parseTime,
  ticksOfDay,
  UNIX_EPOCH_DAY,
  US_PER_DAY_NUMBER,
  US_PER_MINUTE,
  type WallClock,
  wallClockOf,
} from '../datetime.ts';
import {
  type Encoded,
  expected,
  type ParamContext,
  type TypeEncoder,
  type TypeEncoders,
} from './common.ts';

/** 1753-01-01, the first day of datetime, as days since 1970-01-01. */
const DATETIME_MIN_DAY = civilDays(1753, 1, 1);
/** 9999-12-31, the last day of every date type. */
const MAX_DAY = civilDays(9999, 12, 31);
/** 0001-01-01, the first day of date and bigdatetime. */
const MIN_DAY = civilDays(1, 1, 1);
/** 1900-01-01 and 2079-06-06 23:59, smalldatetime's range: days since 1900 and minutes in a u16 each. */
const SMALLDATETIME_MIN_DAY = -UNIX_EPOCH_DAY;
const SMALLDATETIME_MAX_DAY = 0xffff - UNIX_EPOCH_DAY;

/** A Date's or a `YYYY-MM-DD[ HH:MM[:SS[.ffffff]]]` string's wall-clock time. */
function toWallClock(value: unknown, type: string, ctx: ParamContext): WallClock {
  let clock: WallClock | undefined;
  if (value instanceof Date) {
    clock = wallClockOf(value, ctx.timeZone);
    if (clock === undefined) throw new AseError('EPARAM', `an invalid Date can't be a ${type}`);
  } else if (typeof value === 'string') {
    clock = parseDateTime(value);
  }
  if (clock === undefined) {
    throw expected(value, type, 'a Date or a string such as 2026-10-12 13:14:15.123');
  }
  return clock;
}

/** The time of day, in microseconds, of a Date or of an `HH:MM[:SS[.ffffff]]` or date-and-time string. */
function toTimeOfDay(value: unknown, type: string, ctx: ParamContext): number {
  const us =
    typeof value === 'string'
      ? (parseTime(value) ?? parseDateTime(value)?.us)
      : value instanceof Date
        ? toWallClock(value, type, ctx).us
        : undefined;
  if (us === undefined) throw expected(value, type, 'a Date or a string such as 13:14:15.123');
  return us;
}

function checkDay(days: number, min: number, type: string, first: string): void {
  if (days < min || days > MAX_DAY) {
    throw new AseError('EPARAM', `the date is out of ${type}'s range, ${first} to 9999-12-31`);
  }
}

const DATETIMN8: TypeInfo = { dataType: DataType.DATETIMN, length: 8 };
const DATETIMN4: TypeInfo = { dataType: DataType.DATETIMN, length: 4 };
const DATEN: TypeInfo = { dataType: DataType.DATEN, length: 4 };
const TIMEN: TypeInfo = { dataType: DataType.TIMEN, length: 4 };
/** BIGDATETIMEN and BIGTIMEN formats: length 8, then 6, as every live format has it (02 §2.1). */
const BIGDATETIMEN: TypeInfo = { dataType: DataType.BIGDATETIMEN, length: 8, scale: 6 };
const BIGTIMEN: TypeInfo = { dataType: DataType.BIGTIMEN, length: 8, scale: 6 };

/**
 * DATETIMN(8): days since 1900-01-01, then ticks of 1/300 s, rounded as
 * ASE rounds a string or a bigdatetime (cut to the ms, then to the nearest
 * tick, never into the next second; LIVE).
 */
const datetime: TypeEncoder = (value, type, ctx) => {
  if (value === null) return { info: DATETIMN8, data: null };
  const { days, us } = toWallClock(value, type.type, ctx);
  checkDay(days, DATETIME_MIN_DAY, type.type, '1753-01-01');
  const w = new ByteWriter(ctx.byteOrder, 8).i32(days + UNIX_EPOCH_DAY).u32(ticksOfDay(us));
  return { info: DATETIMN8, data: w.toBuffer() };
};

/**
 * DATETIMN(4): days since 1900-01-01 and minutes since midnight, each a
 * `u16`, rounded to the nearest minute (30 s and up rounds up, into the
 * next day if need be). The server doesn't check the minutes (it echoes
 * 1440 as garbage, LIVE), so they're always made right here.
 */
const smalldatetime: TypeEncoder = (value, type, ctx) => {
  if (value === null) return { info: DATETIMN4, data: null };
  const clock = toWallClock(value, type.type, ctx);
  let { days } = clock;
  let minutes = Math.floor((clock.us + US_PER_MINUTE / 2) / US_PER_MINUTE);
  if (minutes === 1440) {
    days += 1;
    minutes = 0;
  }
  if (days < SMALLDATETIME_MIN_DAY || days > SMALLDATETIME_MAX_DAY) {
    throw new AseError(
      'EPARAM',
      `the date is out of smalldatetime's range, 1900-01-01 00:00 to 2079-06-06 23:59`,
    );
  }
  const w = new ByteWriter(ctx.byteOrder, 4).u16(days + UNIX_EPOCH_DAY).u16(minutes);
  return { info: DATETIMN4, data: w.toBuffer() };
};

/** DATEN: days since 1900-01-01, of a Date's or a string's date. */
const date: TypeEncoder = (value, type, ctx) => {
  if (value === null) return { info: DATEN, data: null };
  const { days } = toWallClock(value, type.type, ctx);
  checkDay(days, MIN_DAY, type.type, '0001-01-01');
  return {
    info: DATEN,
    data: new ByteWriter(ctx.byteOrder, 4).i32(days + UNIX_EPOCH_DAY).toBuffer(),
  };
};

/** TIMEN: ticks of 1/300 s since midnight, rounded as datetime's are. */
const time: TypeEncoder = (value, type, ctx) => {
  if (value === null) return { info: TIMEN, data: null };
  const ticks = ticksOfDay(toTimeOfDay(value, type.type, ctx));
  return { info: TIMEN, data: new ByteWriter(ctx.byteOrder, 4).i32(ticks).toBuffer() };
};

/** BIGDATETIMEN: microseconds since 0000-01-01 (02 §3.7). */
const bigdatetime: TypeEncoder = (value, type, ctx) => {
  if (value === null) return { info: BIGDATETIMEN, data: null };
  const { days, us } = toWallClock(value, type.type, ctx);
  checkDay(days, MIN_DAY, type.type, '0001-01-01');
  const total = BigInt(days + BIG_DATETIME_UNIX_DAY) * BigInt(US_PER_DAY_NUMBER) + BigInt(us);
  return { info: BIGDATETIMEN, data: new ByteWriter(ctx.byteOrder, 8).u64(total).toBuffer() };
};

/** BIGTIMEN: microseconds since midnight. */
const bigtime: TypeEncoder = (value, type, ctx) => {
  if (value === null) return { info: BIGTIMEN, data: null };
  const us = toTimeOfDay(value, type.type, ctx);
  return { info: BIGTIMEN, data: new ByteWriter(ctx.byteOrder, 8).u64(BigInt(us)).toBuffer() };
};

/**
 * A Date goes as BIGDATETIMEN, exact to the ms, where the server granted
 * the capabilities for it (93, 94), and as DATETIMN(8), rounded to 1/300 s,
 * where it didn't (ASE before 15.5, gateways, other TDS 5.0 servers), as
 * SAP's drivers keep the newer temporal types behind a capability
 * (02 §3.7, §6; rounding §3.6). A JS Date has no microseconds to lose, and
 * ASE rounds a bigdatetime into a datetime column the same way (LIVE).
 */
export function encodeDate(value: Date, ctx: ParamContext): Encoded {
  const granted = ctx.capabilities?.granted;
  if (
    granted === undefined ||
    (granted.has(RequestCapability.DATA_BIGDATETIME) && granted.has(RequestCapability.DATA_USECS))
  ) {
    return bigdatetime(value, { type: 'bigdatetime' }, ctx);
  }
  try {
    return datetime(value, { type: 'datetime' }, ctx);
  } catch (error) {
    if (!(error instanceof AseError)) throw error;
    throw new AseError(
      'EPARAM',
      `${error.message} (a Date goes as a datetime, as the server didn't grant request capabilities 93 and 94 for bigdatetime)`,
    );
  }
}

/** The date and time types' encoders, by type. */
export const TEMPORAL_ENCODERS: TypeEncoders<
  'datetime' | 'smalldatetime' | 'date' | 'time' | 'bigdatetime' | 'bigtime'
> = {
  datetime,
  smalldatetime,
  date,
  time,
  bigdatetime,
  bigtime,
};
