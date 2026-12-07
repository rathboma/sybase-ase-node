// Argument checks shared by the connection, the pool and the config, so a
// wrong option is refused with the same message wherever it is given.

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
