// The Execution `pool.execute()` returns before it has a connection
// (M8.2): it forwards to the connection's execution once there is one, a
// reader that came first included; the reading's end waits for the
// connection to go back; cancelled or aborted first, it stops waiting and
// the request is never sent.

import { describe, expect, it } from 'vitest';
import { AseError } from '../../../src/errors.ts';
import { DeferredExecution } from '../../../src/pool/deferred-execution.ts';
import { DoneStatus } from '../../../src/protocol/tokens/done.ts';
import {
  createParseContext,
  TokenStreamParser,
} from '../../../src/protocol/tokens/token-stream-parser.ts';
import type { Row } from '../../../src/result.ts';
import { ExecutionStream } from '../../../src/session/execution.ts';
import {
  doneBytes,
  type ResultColumn,
  rowBytes,
  rowFmt2Bytes,
  strictDecoders,
} from '../../helpers/tokens.ts';

const A: ResultColumn[] = [{ name: 'a', type: 'int' }];

/** A connection's execution of a one-column select, with a control that records its calls. */
function inner(): {
  execution: ExecutionStream<Row>;
  calls: string[];
  respond(rows: number): void;
} {
  const calls: string[] = [];
  const execution = new ExecutionStream<Row>(
    { rowMode: 'object', highWaterMark: 1000, errors: 'throw' },
    {
      pause: () => calls.push('pause'),
      resume: () => calls.push('resume'),
      cancel: () => {
        calls.push('cancel');
        return undefined;
      },
    },
  );
  const respond = (rows: number): void => {
    const parser = new TokenStreamParser({
      decoders: strictDecoders(),
      context: createParseContext('le'),
    });
    parser.push(
      Buffer.concat([
        rowFmt2Bytes('le', A),
        ...Array.from({ length: rows }, (_, i) => rowBytes('le', A, [i + 1])),
        doneBytes('le', DoneStatus.COUNT, rows),
      ]),
    );
    for (let token = parser.next(); token !== undefined; token = parser.next()) {
      execution.push(token);
    }
    execution.end();
  };
  return { execution, calls, respond };
}

/** A promise settled by hand: the connection going back to the pool. */
function release(): { promise: Promise<void>; done: () => void; isDone: () => boolean } {
  const { promise, resolve } = Promise.withResolvers<void>();
  let settled = false;
  return {
    promise,
    done: () => {
      settled = true;
      resolve();
    },
    isDone: () => settled,
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => expect.unreachable('it resolved'),
    (error: unknown) => error,
  );
}

describe('DeferredExecution', () => {
  it('rows() taken before there is a connection get the rows once it runs', async () => {
    const deferred = new DeferredExecution<Row>(undefined);
    const rows = deferred.rows();
    const first = rows.next();
    const { execution, respond } = inner();
    deferred.start(execution, Promise.resolve());
    // The reader came first: it has claimed the connection's execution.
    expect(execution.claimed).toBe(true);
    respond(2);
    expect(await first).toEqual({ done: false, value: { a: 1 } });
    expect(await rows.next()).toEqual({ done: false, value: { a: 2 } });
    expect(await rows.next()).toEqual({ done: true, value: undefined });
  });

  it('collect() before there is a connection resolves once the connection is back', async () => {
    const deferred = new DeferredExecution<Row>(undefined);
    const collected = deferred.collect();
    const { execution, respond } = inner();
    const back = release();
    deferred.start(execution, back.promise);
    respond(1);
    let result: unknown;
    void collected.then((value) => {
      result = value;
    });
    await tick();
    expect(result).toBeUndefined();
    back.done();
    expect(await collected).toMatchObject({ rows: [{ a: 1 }] });
  });

  it('the last step of the loop waits for the connection to be back', async () => {
    const deferred = new DeferredExecution<Row>(undefined);
    const { execution, respond } = inner();
    const back = release();
    deferred.start(execution, back.promise);
    respond(1);
    const rows = deferred.rows();
    expect(await rows.next()).toEqual({ done: false, value: { a: 1 } });
    const end = rows.next();
    await tick();
    expect(back.isDone()).toBe(false);
    setImmediate(back.done);
    expect(await end).toEqual({ done: true, value: undefined });
    expect(back.isDone()).toBe(true);
  });

  it('reads once: a second reader throws, before and after it runs', () => {
    const deferred = new DeferredExecution<Row>(undefined);
    deferred.rows();
    expect(() => deferred[Symbol.asyncIterator]()).toThrow(/already being read with rows\(\)/);
    deferred.start(inner().execution, Promise.resolve());
    expect(() => deferred.rows()).toThrow(TypeError);
    return expect(deferred.collect()).rejects.toThrow(TypeError);
  });

  it('cancel() before there is a connection: stops waiting, never runs, ends with ECANCEL', async () => {
    const deferred = new DeferredExecution<Row>(undefined);
    await deferred.cancel();
    expect(deferred.waiting.aborted).toBe(true);
    const { execution } = inner();
    deferred.start(execution, Promise.resolve());
    expect(execution.claimed).toBe(false);
    const error = await rejection(deferred.collect());
    expect(error).toMatchObject({ code: 'ECANCEL' });
  });

  it('a signal that aborts before there is a connection stops waiting; after, it is not watched here', async () => {
    const early = new AbortController();
    const deferred = new DeferredExecution<Row>(early.signal);
    early.abort(new Error('stop'));
    expect(deferred.waiting.aborted).toBe(true);
    expect(await rejection(deferred.collect())).toMatchObject({ code: 'ECANCEL' });

    const late = new AbortController();
    const running = new DeferredExecution<Row>(late.signal);
    const { execution, calls, respond } = inner();
    running.start(execution, Promise.resolve());
    late.abort();
    expect(running.waiting.aborted).toBe(false);
    expect(calls).toEqual([]);
    respond(1);
    expect(await running.collect()).toMatchObject({ rows: [{ a: 1 }] });
  });

  it('an already aborted signal stops it at once', async () => {
    const deferred = new DeferredExecution<Row>(AbortSignal.abort());
    expect(deferred.waiting.aborted).toBe(true);
    expect(await rejection(deferred.collect())).toMatchObject({ code: 'ECANCEL' });
  });

  it('leaving the loop before there is a connection cancels it, and the loop ends', async () => {
    const deferred = new DeferredExecution<Row>(undefined);
    const rows = deferred.rows();
    expect(await rows.return?.()).toEqual({ done: true, value: undefined });
    expect(deferred.waiting.aborted).toBe(true);
    expect(await rows.next()).toEqual({ done: true, value: undefined });
  });

  it('leaving the loop before a connection ends a waiting next() with done, as on a connection', async () => {
    const deferred = new DeferredExecution<Row>(undefined);
    const rows = deferred.rows();
    const pending = rows.next();
    expect(await rows.return?.()).toEqual({ done: true, value: undefined });
    expect(await pending).toEqual({ done: true, value: undefined });
  });

  it('cancel() once running cancels the connection’s execution, then waits for it to be back', async () => {
    const deferred = new DeferredExecution<Row>(undefined);
    const { execution, calls } = inner();
    const back = release();
    deferred.start(execution, back.promise);
    const cancelled = deferred.cancel();
    expect(calls).toEqual(['cancel']);
    setImmediate(back.done);
    await cancelled;
    expect(back.isDone()).toBe(true);
    expect(deferred.waiting.aborted).toBe(false);
  });

  it('fail(): every way of reading it fails with the error', async () => {
    const failure = new AseError('EPOOL_TIMEOUT', 'no connection');
    const iterated = new DeferredExecution<Row>(undefined);
    const loop = iterated[Symbol.asyncIterator]();
    const step = loop.next();
    iterated.fail(failure);
    expect(await rejection(step)).toBe(failure);

    const collected = new DeferredExecution<Row>(undefined);
    collected.fail(failure);
    expect(await rejection(collected.collect())).toBe(failure);
    expect(collected.messages).toEqual([]);
  });
});
