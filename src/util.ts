// Small helpers every layer uses. Pure: nothing here does I/O.

/** Does nothing: for a callback or a promise's rejection that is deliberately ignored. */
export function noop(): void {}

/** An error's message, or `String(value)` for something thrown that isn't an `Error`. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
