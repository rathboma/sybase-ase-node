// within(): a bounded wait, its timer cleared either way.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { within } from '../../src/timeout.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('within', () => {
  it('settles as the wait does, and clears its timer', async () => {
    vi.useFakeTimers();
    await expect(within(100, Promise.resolve(1), () => 'late')).resolves.toBe(1);
    await expect(within(100, Promise.reject(new Error('no')), () => 'late')).rejects.toThrow('no');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives what late() returns or throws once the time is up; the wait is then ignored', async () => {
    vi.useFakeTimers();
    const wait = Promise.withResolvers<number>();
    const late = within(100, wait.promise, () => 'late');
    vi.advanceTimersByTime(100);
    await expect(late).resolves.toBe('late');
    // Rejecting now is no unhandled rejection.
    wait.reject(new Error('after'));
    const thrown = within(10, new Promise<never>(() => {}), () => {
      throw new Error('too slow');
    });
    vi.advanceTimersByTime(10);
    await expect(thrown).rejects.toThrow('too slow');
  });
});
