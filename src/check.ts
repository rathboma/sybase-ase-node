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
