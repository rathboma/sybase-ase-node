// How values of the types JavaScript has no exact match for become JS
// values (docs/protocol/02-datatypes.md §4, D29, D33): 64-bit integers,
// exact decimals, and dates and times. Set on the connection
// (`ConnectOptions.types`) and per request (`RequestOptions.types`), the
// request's choices overriding the connection's one by one.

/**
 * `bigint` and `unsigned bigint`: `bigint` (exact), `string` (exact, and
 * `JSON.stringify` takes it) or `number` (the nearest double: past 2^53
 * not every integer has one).
 */
export type BigintMode = 'bigint' | 'string' | 'number';

/**
 * `numeric`, `decimal`, `money` and `smallmoney`: an exact `string`
 * (`-123.4500`, every scale digit kept, no exponent) or the nearest
 * `number`, which keeps 15 to 17 significant digits.
 */
export type DecimalMode = 'string' | 'number';

/**
 * The date and time types: a `string` of the server's wall-clock time to
 * the type's precision, with no time zone applied, or a `Date`.
 */
export type DateTimeMode = 'string' | 'date';

/**
 * With `dateTime: 'date'`, what a wall-clock time from the server becomes:
 * the `Date` whose UTC fields are that time (`utc`), or whose local fields
 * are (`local`).
 */
export type TimeZoneMode = 'utc' | 'local';

export interface TypeOptions {
  /** `bigint` and `unsigned bigint`. Default `bigint`. */
  readonly bigint?: BigintMode | undefined;
  /** `numeric`, `decimal`, `money` and `smallmoney`. Default `string`. */
  readonly decimal?: DecimalMode | undefined;
  /**
   * `datetime`, `smalldatetime`, `date`, `time`, `bigdatetime` and
   * `bigtime`. Default `string`:
   *
   * | Type | String |
   * |---|---|
   * | `datetime` | `2026-10-12 13:14:15.996` |
   * | `smalldatetime` | `2026-10-12 13:14:00` |
   * | `date` | `2026-10-12` |
   * | `time` | `13:14:15.996` |
   * | `bigdatetime` | `2026-10-12 13:14:15.123456` |
   * | `bigtime` | `13:14:15.123456` |
   *
   * The fraction has the type's digits whatever its value. `date` gives a
   * `Date`, as {@link timeZone} says; a time of day is on 1900-01-01, and
   * bigdatetime and bigtime lose their microseconds.
   */
  readonly dateTime?: DateTimeMode | undefined;
  /**
   * With `dateTime: 'date'`, how the server's wall-clock times map to a
   * `Date`. Default `utc`: `getUTCHours()` and the like give the time as
   * stored, whatever the host's time zone. `local`: `getHours()` and the
   * like do, but a time that doesn't exist in the host's zone (in the hour
   * a daylight-saving change skips) moves on by the size of the gap, as
   * `new Date(year, month, ...)` does.
   */
  readonly timeZone?: TimeZoneMode | undefined;
}

/** Every choice of {@link TypeOptions} made: what the decoders read. */
export interface TypeMapping {
  readonly bigint: BigintMode;
  readonly decimal: DecimalMode;
  readonly dateTime: DateTimeMode;
  readonly timeZone: TimeZoneMode;
}

/** The defaults: exact values, and dates as the server's strings (D29). */
export const DEFAULT_TYPE_MAPPING: TypeMapping = Object.freeze({
  bigint: 'bigint',
  decimal: 'string',
  dateTime: 'string',
  timeZone: 'utc',
});

const CHOICES: { readonly [K in keyof TypeMapping]: readonly TypeMapping[K][] } = {
  bigint: ['bigint', 'string', 'number'],
  decimal: ['string', 'number'],
  dateTime: ['string', 'date'],
  timeZone: ['utc', 'local'],
};

/**
 * `base` with the choices `options` makes in place of its own; an
 * `undefined` choice is none. Throws a `TypeError` when `options` isn't an
 * object or has a key that isn't an option (`datetime` for `dateTime`
 * would otherwise go unnoticed), a `RangeError` for a choice that isn't
 * one.
 */
export function resolveTypeMapping(
  options: TypeOptions | undefined,
  base: TypeMapping = DEFAULT_TYPE_MAPPING,
): TypeMapping {
  if (options === undefined) return base;
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('types must be an object');
  }
  for (const key of Object.keys(options)) {
    if (!Object.hasOwn(CHOICES, key)) {
      throw new TypeError(
        `types has no option ${key}: it takes ${Object.keys(CHOICES).join(', ')}`,
      );
    }
  }
  const { bigint, decimal, dateTime, timeZone } = options;
  if (
    bigint === undefined &&
    decimal === undefined &&
    dateTime === undefined &&
    timeZone === undefined
  )
    return base;
  return Object.freeze({
    bigint: check('bigint', bigint, base.bigint),
    decimal: check('decimal', decimal, base.decimal),
    dateTime: check('dateTime', dateTime, base.dateTime),
    timeZone: check('timeZone', timeZone, base.timeZone),
  });
}

function check<K extends keyof TypeMapping>(
  key: K,
  value: TypeMapping[K] | undefined,
  base: TypeMapping[K],
): TypeMapping[K] {
  if (value === undefined) return base;
  const choices = CHOICES[key];
  if (!choices.includes(value)) {
    throw new RangeError(`types.${key} must be one of ${choices.join(', ')}, not ${String(value)}`);
  }
  return value;
}
