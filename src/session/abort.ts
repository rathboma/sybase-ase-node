// Watching AbortSignals for requests. A caller may pass one signal to many
// requests (a script's statements, a pool's queries): each signal gets a
// single 'abort' listener here, however many requests watch it, so it
// never trips Node's warning about too many listeners on one target.

import { AseError } from '../errors.ts';
import { noop } from '../util.ts';

const watchers = new WeakMap<AbortSignal, Set<() => void>>();

/**
 * Calls `callback` once when `signal` aborts: now if it already has.
 * Returns how to stop watching, for when the request is over.
 */
export function onAbort(signal: AbortSignal, callback: () => void): () => void {
  if (signal.aborted) {
    callback();
    return noop;
  }
  let callbacks = watchers.get(signal);
  if (callbacks === undefined) {
    const added = new Set<() => void>();
    callbacks = added;
    watchers.set(signal, added);
    signal.addEventListener(
      'abort',
      () => {
        watchers.delete(signal);
        runAll([...added]);
      },
      { once: true },
    );
  }
  const watching = callbacks;
  watching.add(callback);
  return () => {
    watching.delete(callback);
  };
}

/** Every callback runs, whatever one throws; the first error is thrown after. */
function runAll(callbacks: readonly (() => void)[]): void {
  let failed = false;
  let failure: unknown;
  for (const callback of callbacks) {
    try {
      callback();
    } catch (error) {
      if (!failed) failure = error;
      failed = true;
    }
  }
  if (failed) throw failure;
}

/** What a request aborted by `signal` fails with: `ECANCEL`, the signal's reason as its cause. */
export function abortError(signal: AbortSignal): AseError {
  return new AseError('ECANCEL', 'the request was aborted', { cause: signal.reason });
}
