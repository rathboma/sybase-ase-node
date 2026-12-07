// The cancel state machine (03 §8) on its own: the acknowledgement, the
// probes that put the connection back in step, the timeout.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AseError } from '../../../src/errors.ts';
import type { Token } from '../../../src/protocol/tokens/decoders.ts';
import { DoneStatus, TranState } from '../../../src/protocol/tokens/done.ts';
import { Cancel, messageTail, probeSql } from '../../../src/session/cancel.ts';
import { doneBytes, eedBytes, parseMessage } from '../../helpers/tokens.ts';

const { ATTN, MORE } = DoneStatus;
const REASON = new AseError('ECANCEL', 'the request was cancelled');

function tokens(...parts: Buffer[]): Token[] {
  return parseMessage([Buffer.concat(parts)], 'le');
}

/** A probe's answer: error 137 naming its variable. */
function answer(n: number): Buffer {
  const name = probeSql(n).slice('select '.length);
  return eedBytes('le', { number: 137, severity: 15, message: `Must declare variable '${name}'.` });
}

function cancel(timeoutMs = 0): { c: Cancel; probes: number[]; timedOut: AseError[] } {
  const probes: number[] = [];
  const timedOut: AseError[] = [];
  let n = 40;
  const c = new Cancel(REASON, {
    byteOrder: 'le',
    timeoutMs,
    onTimeout: (error) => timedOut.push(error),
    probe: () => {
      probes.push(++n);
      return n;
    },
  });
  return { c, probes, timedOut };
}

/** Feeds a whole message: its tokens, then its end. */
function message(c: Cancel, ...parts: Buffer[]): ReturnType<Cancel['messageEnd']> {
  const bytes = Buffer.concat(parts);
  for (const token of tokens(bytes)) c.token(token);
  return c.messageEnd(messageTail(Buffer.alloc(0), bytes));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Cancel', () => {
  it('drops the response up to the acknowledgement, then probes until one is answered', () => {
    const { c, probes } = cancel();
    // The request's own response, complete before the attention: no acknowledgement yet.
    expect(message(c, doneBytes('le')).over).toBe(false);
    expect(probes).toEqual([]);
    expect(message(c, doneBytes('le', ATTN)).over).toBe(false);
    expect(probes).toEqual([41]);
    // 15.7's unasked DONE: answers no probe, so another goes out.
    expect(message(c, doneBytes('le')).over).toBe(false);
    expect(probes).toEqual([41, 42]);
    // The first probe's answer: one more answer is due, the second's.
    expect(message(c, answer(41), doneBytes('le')).over).toBe(false);
    expect(message(c, answer(42), doneBytes('le')).over).toBe(true);
    expect(c.failure(false, false)).toBe(REASON);
  });

  it('an acknowledgement at the end of a message that does not parse', () => {
    const { c, probes } = cancel();
    expect(c.parsing).toBe(true);
    expect(c.unparsable(new Error('cut short'))).toBe(true);
    expect(c.parsing).toBe(false);
    const ack = doneBytes('le', ATTN, 0, { tranState: TranState.ABORTED });
    const step = c.messageEnd(messageTail(Buffer.from([1, 2, 3]), ack));
    expect(step).toMatchObject({ over: false, resetParser: true });
    expect(step.last).toMatchObject({ type: 'DONE', status: ATTN, tranState: TranState.ABORTED });
    expect(c.parsing).toBe(true);
    expect(probes).toEqual([41]);
    expect(message(c, answer(41), doneBytes('le')).over).toBe(true);
    // A transaction open before, gone now, and the acknowledgement says aborted.
    expect(c.failure(true, false).message).toMatch(
      /the transaction that was open has been rolled back$/,
    );
    expect(c.failure(true, false).code).toBe('ECANCEL');
  });

  it('a rollback without an aborted transaction state: the reason as it is', () => {
    const { c } = cancel();
    message(c, doneBytes('le', ATTN, 0, { tranState: TranState.COMPLETED }));
    message(c, answer(41), doneBytes('le'));
    expect(c.failure(true, false)).toBe(REASON);
  });

  it('reads a big-endian acknowledgement from the tail', () => {
    const big = new Cancel(REASON, {
      byteOrder: 'be',
      timeoutMs: 0,
      onTimeout() {},
      probe: () => 1,
    });
    expect(big.unparsable(new Error('cut short'))).toBe(true);
    const step = big.messageEnd(doneBytes('be', ATTN, 7, { tranState: TranState.ABORTED }));
    expect(step.last).toMatchObject({ status: ATTN, tranState: TranState.ABORTED, count: 7 });
  });

  it('a message that does not parse and has no acknowledgement throws why', () => {
    const { c } = cancel();
    const why = new Error('cut short');
    c.unparsable(why);
    expect(() => c.messageEnd(messageTail(Buffer.alloc(0), doneBytes('le', MORE)))).toThrow(why);
  });

  it('once probing, anything that does not parse is not tolerated', () => {
    const { c } = cancel();
    message(c, doneBytes('le', ATTN));
    expect(c.unparsable(new Error('x'))).toBe(false);
  });

  it('gives up after six probes no answer names: EPROTOCOL', () => {
    const { c, probes } = cancel();
    message(c, doneBytes('le', ATTN));
    for (let i = 0; i < 5; i++) message(c, doneBytes('le'));
    expect(probes).toHaveLength(6);
    expect(() => message(c, doneBytes('le'))).toThrow(
      expect.objectContaining({ code: 'EPROTOCOL' }) as Error,
    );
  });

  it('a packet with ATTNACK counts as the acknowledgement', () => {
    const { c, probes } = cancel();
    c.packetAcked();
    message(c, doneBytes('le'));
    expect(probes).toEqual([41]);
  });

  it('times out with ECANCEL_TIMEOUT, its cause the reason; not once stopped', () => {
    vi.useFakeTimers();
    const late = cancel(100);
    vi.advanceTimersByTime(100);
    expect(late.timedOut).toHaveLength(1);
    expect(late.timedOut[0]).toMatchObject({ code: 'ECANCEL_TIMEOUT', cause: REASON });
    const stopped = cancel(100);
    stopped.c.stop();
    vi.advanceTimersByTime(1000);
    expect(stopped.timedOut).toEqual([]);
  });
});
