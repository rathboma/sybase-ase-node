// Small helpers every layer uses. Pure: nothing here does I/O.

/** Does nothing: for a callback or a promise's rejection that is deliberately ignored. */
export function noop(): void {}

/** An error's message, or `String(value)` for something thrown that isn't an `Error`. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `1 value`, `2 values`: a count with its noun. */
export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
