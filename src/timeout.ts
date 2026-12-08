// A wait with a time limit, for the driver's own bounded waits (a pool's
// validation ping, the logout's answer): one timer, cleared as soon as the
// wait is over either way. Requests have their own timeout (D51,
// src/session/deadline.ts), which pauses while reading does.

/**
 * What `wait` settles with, or, if `ms` pass first, what `late` returns
 * (or throws). `wait` settling later is ignored: its rejection is handled.
 */
export function within<T, L>(ms: number, wait: Promise<T>, late: () => L): Promise<T | L> {
  return new Promise<T | L>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        resolve(late());
      } catch (error) {
        reject(error);
      }
    }, ms);
    wait.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
