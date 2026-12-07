// Watching AbortSignals for requests. A caller may pass one signal to many
// requests (a script's statements, a pool's queries): each signal gets a
// single 'abort' listener here, however many requests watch it, so it
// never trips Node's warning about too many listeners on one target, and
// loses it again once none does. Node 22.13 stopped warning for an
// AbortSignal's listeners (nodejs#55816), but the engines floor, 22.12,
// still warns past 10, so this stays (#109).

import { AseError } from '../errors.ts';
import { noop } from '../util.ts';

/** A signal's watchers, and the one 'abort' listener that tells them. */
interface Watchers {
  readonly callbacks: Set<() => void>;
  readonly listener: () => void;
}

const watchers = new WeakMap<AbortSignal, Watchers>();

/**
 * Calls `callback` once when `signal` aborts: now if it already has.
 * Returns how to stop watching, for when the request is over; once
 * nothing watches the signal, its listener is taken off.
 */
export function onAbort(signal: AbortSignal, callback: () => void): () => void {
  if (signal.aborted) {
    callback();
    return noop;
  }
  let watching = watchers.get(signal);
  if (watching === undefined) {
    const callbacks = new Set<() => void>();
    const listener = (): void => {
      watchers.delete(signal);
      runAll([...callbacks]);
    };
    watching = { callbacks, listener };
    watchers.set(signal, watching);
    signal.addEventListener('abort', listener, { once: true });
  }
  const { callbacks, listener } = watching;
  callbacks.add(callback);
  return () => {
    if (!callbacks.delete(callback) || callbacks.size > 0) return;
    if (watchers.get(signal)?.listener === listener) watchers.delete(signal);
    signal.removeEventListener('abort', listener);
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
