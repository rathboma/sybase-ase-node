// Watching AbortSignals for requests (src/session/abort.ts): one listener
// per signal however many requests watch it, each told once.

import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import { AseError } from '../../../src/errors.ts';
import { abortError, onAbort } from '../../../src/session/abort.ts';

describe('onAbort', () => {
  it('calls back once when the signal aborts', () => {
    const controller = new AbortController();
    const calls: string[] = [];
    onAbort(controller.signal, () => calls.push('a'));
    expect(calls).toEqual([]);
    controller.abort();
    controller.abort();
    expect(calls).toEqual(['a']);
  });

  it('calls back at once for a signal that has already aborted', () => {
    const calls: string[] = [];
    const stop = onAbort(AbortSignal.abort(), () => calls.push('now'));
    expect(calls).toEqual(['now']);
    stop();
  });

  it('adds one listener to a signal, however many watch it', () => {
    const controller = new AbortController();
    const { signal } = controller;
    const calls: number[] = [];
    for (let i = 0; i < 50; i++) onAbort(signal, () => calls.push(i));
    expect(getEventListeners(signal, 'abort')).toHaveLength(1);
    controller.abort();
    expect(calls).toEqual(Array.from({ length: 50 }, (_, i) => i));
  });

  it('stops watching: a request that is over hears nothing', () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const stop = onAbort(controller.signal, () => calls.push('over'));
    onAbort(controller.signal, () => calls.push('running'));
    stop();
    stop();
    controller.abort();
    expect(calls).toEqual(['running']);
  });

  it('takes its listener off once nothing watches the signal', () => {
    const controller = new AbortController();
    const { signal } = controller;
    const calls: string[] = [];
    const first = onAbort(signal, () => calls.push('first'));
    const second = onAbort(signal, () => calls.push('second'));
    first();
    expect(getEventListeners(signal, 'abort')).toHaveLength(1);
    second();
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    // Watched again: a listener of its own again.
    onAbort(signal, () => calls.push('third'));
    expect(getEventListeners(signal, 'abort')).toHaveLength(1);
    controller.abort();
    expect(calls).toEqual(['third']);
  });

  it('tells every watcher, whatever one of them throws', async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown): void => {
      uncaught.push(error);
    };
    // What an 'abort' listener throws surfaces as an uncaught exception, a tick later.
    const listeners = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', onUncaught);
    try {
      onAbort(controller.signal, () => {
        throw new Error('first');
      });
      onAbort(controller.signal, () => calls.push('second'));
      controller.abort();
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('uncaughtException', onUncaught);
      for (const listener of listeners) process.on('uncaughtException', listener);
    }
    expect(calls).toEqual(['second']);
    expect(uncaught).toEqual([new Error('first')]);
  });
});

describe('abortError', () => {
  it('is ECANCEL, the signal’s reason as its cause', () => {
    const reason = new Error('stop pressed');
    const error = abortError(AbortSignal.abort(reason));
    expect(error).toBeInstanceOf(AseError);
    expect(error).toMatchObject({ code: 'ECANCEL', message: 'the request was aborted' });
    expect(error.cause).toBe(reason);
  });
});
