// A request's timeout clock (D51): stops while reading is paused.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Deadline } from '../../../src/session/deadline.ts';

describe('Deadline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('expires once, ms after start()', () => {
    const expire = vi.fn();
    const deadline = new Deadline(100, expire);
    vi.advanceTimersByTime(500);
    expect(expire).not.toHaveBeenCalled();
    deadline.start();
    deadline.start();
    vi.advanceTimersByTime(99);
    expect(expire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(expire).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1000);
    expect(expire).toHaveBeenCalledOnce();
  });

  it('does not count paused time, however many pauses', () => {
    const expire = vi.fn();
    const deadline = new Deadline(100, expire);
    deadline.start();
    vi.advanceTimersByTime(40);
    deadline.pause();
    deadline.pause();
    vi.advanceTimersByTime(1000);
    deadline.resume();
    vi.advanceTimersByTime(30);
    deadline.pause();
    vi.advanceTimersByTime(1000);
    deadline.resume();
    deadline.resume();
    vi.advanceTimersByTime(29);
    expect(expire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(expire).toHaveBeenCalledOnce();
  });

  it('paused before start(): starts on resume()', () => {
    const expire = vi.fn();
    const deadline = new Deadline(50, expire);
    deadline.pause();
    deadline.start();
    vi.advanceTimersByTime(1000);
    expect(expire).not.toHaveBeenCalled();
    deadline.resume();
    vi.advanceTimersByTime(50);
    expect(expire).toHaveBeenCalledOnce();
  });

  it('never expires once cleared, paused or not', () => {
    const expire = vi.fn();
    const deadline = new Deadline(50, expire);
    deadline.start();
    deadline.pause();
    deadline.clear();
    deadline.resume();
    deadline.start();
    vi.advanceTimersByTime(1000);
    expect(expire).not.toHaveBeenCalled();
  });
});
