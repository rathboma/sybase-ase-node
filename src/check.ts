// Argument checks shared by the connection, the pool and the config, so a
// wrong option is refused with the same message wherever it is given.

import type { ErrorMode, RowMode } from './result.ts';

/** `value` if it is one of `choices`; throws a `RangeError` naming them otherwise. */
export function checkOneOf<T>(name: string, value: T, choices: readonly T[]): T {
  if (!choices.includes(value)) {
    throw new RangeError(`${name} must be one of ${choices.join(', ')}, not ${String(value)}`);
  }
  return value;
}

/** Throws a `TypeError` unless `value` is an object (not `null`). */
export function checkObject(name: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError(`${name} must be an object`);
  }
}

/** Throws a `TypeError` unless a method's `options` are an object, or left out. */
export function checkOptionsObject(options: unknown): void {
  if (options !== undefined) checkObject('options', options);
}

/**
 * The option names a function takes, as an object keyed by them: written
 * as a `Record` of the options type, so the compiler keeps it in step.
 */
export type OptionNames<T> = { readonly [K in keyof Required<T>]: true };

/**
 * Throws a `TypeError` for an option of `options` that `known` doesn't
 * name (a misspelling would otherwise be ignored), suggesting the one it
 * likely meant. An unknown option whose value is `undefined` is let be.
 */
export function checkKnownOptions(
  name: string,
  options: object,
  known: Readonly<Record<string, true>>,
): void {
  for (const [key, value] of Object.entries(options)) {
    if (Object.hasOwn(known, key) || value === undefined) continue;
    const names = Object.keys(known);
    const close = names.find((k) => isLike(k, key));
    throw new TypeError(
      close === undefined
        ? `${name} has no option ${key}: it takes ${names.join(', ')}`
        : `${name} has no option ${key}: did you mean ${close}?`,
    );
  }
}

/** `a` and `b` differ only in case, or by a letter or two at the end (`ansiNulls`). */
function isLike(a: string, b: string): boolean {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return long.startsWith(short) && long.length - short.length <= 2 && short.length >= 4;
}

const ROW_MODES: readonly RowMode[] = ['object', 'array'];

/** The longest delay a timer takes: 2^31 - 1 ms, some 24 days. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** `value` if it is a {@link RowMode}; throws a `RangeError` otherwise. */
export function checkRowMode(value: RowMode): RowMode {
  return checkOneOf('rowMode', value, ROW_MODES);
}

const ERROR_MODES: readonly ErrorMode[] = ['throw', 'report'];

/** `value` if it is an {@link ErrorMode}; throws a `RangeError` otherwise. */
export function checkErrorMode(value: ErrorMode): ErrorMode {
  return checkOneOf('errors', value, ERROR_MODES);
}

/** `value` if it is a whole number of events, 0 or more; throws a `RangeError` otherwise. */
export function checkHighWaterMark(value: number): number {
  if (!(Number.isSafeInteger(value) && value >= 0)) {
    throw new RangeError(`highWaterMark must be a whole number, 0 or more, not ${String(value)}`);
  }
  return value;
}

/** `value` if it is a time in ms a timer can take, 0 for none; throws a `RangeError` otherwise. */
export function checkTimeout(name: string, value: number): number {
  checkInteger(name, value, 0, MAX_TIMEOUT_MS);
  return value;
}

/** `value` if it is an `AbortSignal`, of any realm; throws a `TypeError` otherwise. */
export function checkSignal(value: AbortSignal): AbortSignal {
  const signal = value as Partial<AbortSignal> | null;
  if (
    typeof signal !== 'object' ||
    signal === null ||
    typeof signal.aborted !== 'boolean' ||
    typeof signal.addEventListener !== 'function'
  ) {
    throw new TypeError('signal must be an AbortSignal');
  }
  return value;
}

/** Throws a `RangeError` unless `value` is an integer from `min` to `max`. */
export function checkInteger(name: string, value: number, min: number, max: number): void {
  if (!(Number.isInteger(value) && value >= min && value <= max)) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}, not ${value}`);
  }
}
