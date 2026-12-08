// The Execution behind conn.execute() (M6.1, docs/research/ecosystem.md
// §2.4, §4.3), with a fake session: events in order, the backpressure
// thresholds, the end of the stream, errors, cancel (M6.2: the reading
// ends once the session is done with the request) and the single reader.

import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import { AseError, ServerError } from '../../../src/errors.ts';
import { AltOperator } from '../../../src/protocol/tokens/altfmt.ts';
import { DoneStatus } from '../../../src/protocol/tokens/done.ts';
import { TokenCode } from '../../../src/protocol/tokens/index.ts';
import {
  createParseContext,
  TokenStreamParser,
} from '../../../src/protocol/tokens/token-stream-parser.ts';
import type { ErrorMode, ResultEvent, Row } from '../../../src/result.ts';
import { type ExecutionControl, ExecutionStream } from '../../../src/session/execution.ts';
import { DataType } from '../../../src/types/datatypes.ts';
import {
  doneBytes,
  eedBytes,
  type ResultColumn,
  returnStatusBytes,
  rowBytes,
  rowFmt2Bytes,
  strictDecoders,
  tokenBytes,
} from '../../helpers/tokens.ts';

const { MORE, COUNT, ERROR, INXACT } = DoneStatus;
const A: ResultColumn[] = [{ name: 'a', type: 'int' }];

/** A fake session: records what the execution asks of it. */
class FakeControl implements ExecutionControl {
  readonly calls: string[] = [];
  /** Settles when the session is done with a request cancelled in flight. */
  readonly cancelled = Promise.withResolvers<void>();
  /** What the execution was cancelled with. */
  reason: AseError | undefined;
  /** The request has been sent: false for one still in the queue. */
  private readonly sent: boolean;
  constructor(sent: boolean) {
    this.sent = sent;
  }
  pause(): void {
    this.calls.push('pause');
  }
  resume(): void {
    this.calls.push('resume');
  }
  cancel(reason: AseError): Promise<void> | undefined {
    this.calls.push('cancel');
    this.reason = reason;
    return this.sent ? this.cancelled.promise : undefined;
  }
}

interface Options {
  highWaterMark?: number;
  errors?: ErrorMode;
  /** The request is still in the queue. */
  queued?: boolean;
}

function execution({ highWaterMark = 1000, errors = 'throw', queued = false }: Options = {}): {
  execution: ExecutionStream<Row>;
  control: FakeControl;
  push(...tokens: Buffer[]): void;
} {
  const control = new FakeControl(!queued);
  const execution = new ExecutionStream<Row>({ rowMode: 'object', highWaterMark, errors }, control);
  // One parser for the whole response: a ROW needs the format pushed before it.
  const parser = new TokenStreamParser({
    decoders: strictDecoders(),
    context: createParseContext('le'),
  });
  const push = (...tokens: Buffer[]): void => {
    parser.push(Buffer.concat(tokens));
    for (let token = parser.next(); token !== undefined; token = parser.next()) {
      execution.push(token);
    }
  };
  return { execution, control, push };
}

/** A result set of `rows` rows (1, 2, ...): its format, rows and DONE(COUNT) with `status`. */
function select(rows: number, status: number = MORE): Buffer[] {
  return [
    rowFmt2Bytes('le', A),
    ...Array.from({ length: rows }, (_, i) => rowBytes('le', A, [i + 1])),
    doneBytes('le', status | COUNT, rows),
  ];
}

/** `select a ... compute sum(a)` over rows 1 and 2: the rows, then a compute row of 3. */
const computeSum: Buffer[] = [
  rowFmt2Bytes('le', A),
  tokenBytes('le', TokenCode.ALTFMT, (w) => {
    w.u16(1).u8(1);
    w.u8(AltOperator.SUM).u8(1).i32(7).u8(DataType.INTN).u8(4).u8(0);
    w.u8(0);
  }),
  rowBytes('le', A, [1]),
  rowBytes('le', A, [2]),
  tokenBytes('le', TokenCode.ALTROW, (w) => w.u16(1).u8(4).i32(3)),
  doneBytes('le', COUNT, 3),
];

const raiserror = eedBytes('le', { number: 50000, severity: 16, message: 'boom', line: 1 });

async function all<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) items.push(item);
  return items;
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => expect.unreachable('it resolved'),
    (error: unknown) => error,
  );
}

describe('ExecutionStream events', () => {
  it('in the order the server sent them, result sets counted from 0', async () => {
    const { execution, push } = execution_();
    push(
      ...select(2),
      eedBytes('le', { number: 0, severity: 10, message: 'hi' }),
      doneBytes('le', MORE),
      returnStatusBytes('le', 7),
      ...select(1, INXACT),
    );
    execution.end();
    const events = await all(execution);
    expect(events).toEqual<ResultEvent<Row>[]>([
      { kind: 'columns', resultSet: 0, columns: [expect.objectContaining({ name: 'a' })] },
      { kind: 'row', resultSet: 0, row: { a: 1 } },
      { kind: 'row', resultSet: 0, row: { a: 2 } },
      { kind: 'done', token: 'DONE', rowCount: 2, more: true, error: false, inTransaction: false },
      { kind: 'message', message: expect.objectContaining({ message: 'hi', severity: 10 }) },
      { kind: 'done', token: 'DONE', more: true, error: false, inTransaction: false },
      { kind: 'returnStatus', value: 7 },
      { kind: 'columns', resultSet: 1, columns: [expect.objectContaining({ name: 'a' })] },
      { kind: 'row', resultSet: 1, row: { a: 1 } },
      { kind: 'done', token: 'DONE', rowCount: 1, more: false, error: false, inTransaction: true },
    ]);
    // The events carried it: an iterator's execution keeps the errors only.
    expect(execution.messages).toEqual([]);
  });

  it('COMPUTE rows: a result set of their own, its columns event saying what it sums up', async () => {
    const { execution, push } = execution_();
    push(...computeSum);
    execution.end();
    expect(await all(execution)).toEqual<ResultEvent<Row>[]>([
      { kind: 'columns', resultSet: 0, columns: [expect.objectContaining({ name: 'a' })] },
      { kind: 'row', resultSet: 0, row: { a: 1 } },
      { kind: 'row', resultSet: 0, row: { a: 2 } },
      {
        kind: 'columns',
        resultSet: 1,
        columns: [expect.objectContaining({ name: 'sum(a)', aggregate: 'sum' })],
        compute: { id: 1, by: [] },
      },
      { kind: 'row', resultSet: 1, row: { 'sum(a)': 3 } },
      { kind: 'done', token: 'DONE', rowCount: 3, more: false, error: false, inTransaction: false },
    ]);
  });

  it('collect(): COMPUTE result sets keep their compute, queued events or not', async () => {
    const { execution, push } = execution_();
    push(...computeSum.slice(0, -2));
    const collecting = execution.collect();
    push(...computeSum.slice(-2));
    execution.end();
    const result = await collecting;
    expect(result.resultSets.map((s) => [s.compute, s.rows])).toEqual([
      [undefined, [{ a: 1 }, { a: 2 }]],
      [{ id: 1, by: [] }, [{ 'sum(a)': 3 }]],
    ]);
  });

  it('messages: iterating the events keeps the errors only; rows() and collect() keep all', async () => {
    const info = eedBytes('le', { number: 0, severity: 10, message: 'progress' });
    const tokens = [info, doneBytes('le', MORE), raiserror, doneBytes('le', MORE | ERROR), info];
    const iterated = execution_({ errors: 'report' });
    iterated.push(info); // before anyone reads: kept until the iterator claims it
    const iterator = iterated.execution[Symbol.asyncIterator]();
    iterated.push(...tokens, doneBytes('le'));
    iterated.execution.end();
    for (let r = await iterator.next(); !r.done; r = await iterator.next());
    expect(iterated.execution.messages.map((m) => m.number)).toEqual([50000]);

    const rowsOnly = execution_({ errors: 'report' });
    rowsOnly.push(...tokens, doneBytes('le'));
    rowsOnly.execution.end();
    await all(rowsOnly.execution.rows());
    expect(rowsOnly.execution.messages.map((m) => m.message)).toEqual([
      'progress',
      'boom',
      'progress',
    ]);
  });

  it('a statement that failed with informational messages only: the error names the last one', async () => {
    const { execution, push } = execution_();
    const aborted = eedBytes('le', {
      number: 3621,
      severity: 10,
      message: 'Command has been aborted.',
    });
    push(aborted, doneBytes('le', ERROR | COUNT, 0));
    execution.end();
    const error = await rejection(all(execution));
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ number: 3621 });
    expect((error as ServerError).messages).toEqual([expect.objectContaining({ number: 3621 })]);
  });

  it('reach a reader that is already waiting', async () => {
    const { execution, push } = execution_();
    const iterator = execution[Symbol.asyncIterator]();
    const first = iterator.next();
    const second = iterator.next();
    push(rowFmt2Bytes('le', A), rowBytes('le', A, [5]));
    expect(await first).toEqual({
      done: false,
      value: expect.objectContaining({ kind: 'columns' }),
    });
    expect(await second).toEqual({
      done: false,
      value: { kind: 'row', resultSet: 0, row: { a: 5 } },
    });
    const third = iterator.next();
    push(doneBytes('le', COUNT, 1));
    execution.end();
    expect((await third).value).toMatchObject({ kind: 'done', token: 'DONE', rowCount: 1 });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });

  it('rows(): the rows of every result set, nothing else', async () => {
    const { execution, push } = execution_();
    push(...select(2), raiserror, doneBytes('le', MORE | ERROR), ...select(1, 0));
    execution.end();
    const rows: Row[] = [];
    await expect(async () => {
      for await (const row of execution.rows()) rows.push(row);
    }).rejects.toThrow(ServerError);
    expect(rows).toEqual([{ a: 1 }, { a: 2 }, { a: 1 }]);
    expect(execution.messages).toEqual([expect.objectContaining({ number: 50000 })]);
  });
});

describe('ExecutionStream backpressure', () => {
  it('pauses past highWaterMark waiting events, resumes once half are taken', async () => {
    const { execution, control, push } = execution_({ highWaterMark: 4 });
    push(rowFmt2Bytes('le', A), rowBytes('le', A, [1]), rowBytes('le', A, [2]));
    push(rowBytes('le', A, [3]));
    expect(control.calls).toEqual([]);
    push(rowBytes('le', A, [4])); // 5 waiting: columns and 4 rows
    expect(control.calls).toEqual(['pause']);
    push(rowBytes('le', A, [5]), rowBytes('le', A, [6]));
    expect(control.calls).toEqual(['pause']);

    const iterator = execution[Symbol.asyncIterator]();
    for (let waiting = 7; waiting > 3; waiting--) {
      await iterator.next();
      expect(control.calls).toEqual(['pause']);
    }
    await iterator.next(); // 2 waiting
    expect(control.calls).toEqual(['pause', 'resume']);
    await iterator.next();
    await iterator.next();
    expect(control.calls).toEqual(['pause', 'resume']);
  });

  it('highWaterMark 0: pauses as soon as an event waits, resumes once it is taken', async () => {
    const { execution, control, push } = execution_({ highWaterMark: 0 });
    const iterator = execution[Symbol.asyncIterator]();
    const waiting = iterator.next();
    push(rowFmt2Bytes('le', A));
    expect(control.calls).toEqual([]); // the waiting reader took it
    await waiting;
    push(rowBytes('le', A, [1]));
    expect(control.calls).toEqual(['pause']);
    await iterator.next();
    expect(control.calls).toEqual(['pause', 'resume']);
  });

  it('counts the events rows() skips until it takes them', async () => {
    const { execution, control, push } = execution_({ highWaterMark: 2 });
    push(...select(2));
    expect(control.calls).toEqual(['pause']);
    const rows = execution.rows();
    await rows.next();
    expect(control.calls).toEqual(['pause']); // columns skipped, row 1 taken: 2 waiting
    await rows.next();
    expect(control.calls).toEqual(['pause', 'resume']);
  });

  it('collect() takes what waits and resumes: it keeps everything anyway', async () => {
    const { execution, control, push } = execution_({ highWaterMark: 1 });
    push(...select(3));
    expect(control.calls).toEqual(['pause']);
    const result = execution.collect();
    expect(control.calls).toEqual(['pause', 'resume']);
    push(...select(500, 0));
    execution.end();
    const { resultSets, rowCounts } = await result;
    expect(resultSets.map((s) => s.rows.length)).toEqual([3, 500]);
    expect(rowCounts).toEqual([3, 500]);
    expect(control.calls).toEqual(['pause', 'resume']);
  });
});

describe('ExecutionStream errors', () => {
  it('a server error: a message event, then the iteration throws at the end', async () => {
    const { execution, push } = execution_();
    push(...select(1), raiserror, doneBytes('le', MORE | ERROR), ...select(1, 0));
    execution.end();
    const events: string[] = [];
    const error = await rejection(
      (async () => {
        for await (const event of execution) events.push(event.kind);
      })(),
    );
    expect(events).toEqual(['columns', 'row', 'done', 'message', 'done', 'columns', 'row', 'done']);
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ number: 50000, message: 'boom', partial: undefined });
    expect((error as ServerError).messages).toHaveLength(1);
  });

  it("errors: 'report': the iteration ends normally, the error among the messages", async () => {
    const { execution, push } = execution_({ errors: 'report' });
    push(raiserror, doneBytes('le', ERROR));
    execution.end();
    const events = await all(execution);
    expect(events.map((e) => e.kind)).toEqual(['message', 'done']);
    expect(events[1]).toMatchObject({ error: true });
  });

  it("collect() with errors: 'report' resolves with every result set", async () => {
    const { execution, push } = execution_({ errors: 'report' });
    push(...select(1), raiserror, doneBytes('le', MORE | ERROR), ...select(2, 0));
    execution.end();
    const result = await execution.collect();
    expect(result.resultSets.map((s) => s.rows.length)).toEqual([1, 2]);
    expect(result.messages).toEqual([expect.objectContaining({ number: 50000, severity: 16 })]);
  });

  it('collect() rejects with the ServerError, the results as partial', async () => {
    const { execution, push } = execution_();
    push(...select(1), raiserror, doneBytes('le', ERROR));
    const promise = execution.collect();
    execution.end();
    const error = await rejection(promise);
    expect(error).toBeInstanceOf(ServerError);
    expect((error as ServerError).partial?.rows).toEqual([{ a: 1 }]);
  });

  it('a failure: the events before it, then it is thrown', async () => {
    const { execution, push } = execution_();
    push(rowFmt2Bytes('le', A), rowBytes('le', A, [1]));
    const failure = new AseError('ECLOSED', 'the server closed the connection');
    execution.fail(failure);
    execution.end(); // ignored: it already failed
    const events: string[] = [];
    const error = await rejection(
      (async () => {
        for await (const event of execution) events.push(event.kind);
      })(),
    );
    expect(events).toEqual(['columns', 'row']);
    expect(error).toBe(failure);
  });

  it('a failure reaches a waiting reader, and collect()', async () => {
    const { execution } = execution_();
    const iterator = execution[Symbol.asyncIterator]();
    const waiting = iterator.next();
    const failure = new AseError('ESOCKET', 'reset');
    execution.fail(failure);
    expect(await rejection(waiting)).toBe(failure);
    expect(await iterator.next()).toEqual({ done: true, value: undefined });

    const other = execution_().execution;
    const collected = other.collect();
    other.fail(failure);
    expect(await rejection(collected)).toBe(failure);
  });

  it('failed(): every way of reading it fails', async () => {
    const error = new AseError('EPARAM', 'bad value');
    expect(await rejection(ExecutionStream.failed(error).collect())).toBe(error);
    expect(await rejection(all(ExecutionStream.failed(error)))).toBe(error);
    expect(await rejection(all(ExecutionStream.failed(error).rows()))).toBe(error);
    await ExecutionStream.failed(error).cancel();
  });
});

describe('ExecutionStream collect() with a finish hook', () => {
  it('a hook that throws rejects collect(), never leaving it pending', async () => {
    const control = new FakeControl(true);
    const execution = new ExecutionStream<Row>(
      {
        rowMode: 'object',
        highWaterMark: 10,
        errors: 'throw',
        finish: () => {
          throw new Error('finish failed');
        },
      },
      control,
    );
    const collected = execution.collect();
    execution.end();
    expect(await rejection(collected)).toMatchObject({ message: 'finish failed' });
  });
});

describe('ExecutionStream: read once', () => {
  it('a second reader is a TypeError, whichever way', async () => {
    const { execution } = execution_();
    execution[Symbol.asyncIterator]();
    expect(() => execution.rows()).toThrow(TypeError);
    expect(() => execution[Symbol.asyncIterator]()).toThrow(
      /already being read as an async iterable/,
    );
    await expect(execution.collect()).rejects.toThrow(TypeError);

    const collected = execution_().execution;
    void collected.collect();
    expect(() => collected[Symbol.asyncIterator]()).toThrow(/with collect\(\)/);
  });
});

describe('ExecutionStream cancel', () => {
  it('in flight: drops what waits, asks the session to stop, and ends with ECANCEL once it has', async () => {
    const { execution, control, push } = execution_({ highWaterMark: 1 });
    push(...select(3));
    const iterator = execution[Symbol.asyncIterator]();
    await iterator.next();
    const cancelled = execution.cancel();
    expect(control.calls).toEqual(['pause', 'resume', 'cancel']);
    expect(control.reason).toMatchObject({ code: 'ECANCEL' });
    push(...select(3, 0)); // the rest of the response: dropped

    let settled = false;
    let ended = false;
    void cancelled.then(() => {
      settled = true;
    });
    const next = iterator.next();
    next.catch(() => {
      ended = true;
    });
    await tick();
    // Until the session is done with the request: the server has acknowledged.
    expect([settled, ended]).toEqual([false, false]);
    control.cancelled.resolve();
    execution.end();
    await cancelled;
    expect(await rejection(next)).toBe(control.reason);
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });

  it('in flight: a pending collect() rejects once the session is done', async () => {
    const { execution, control } = execution_();
    const collected = execution.collect();
    void execution.cancel();
    control.cancelled.resolve();
    execution.end();
    expect(await rejection(collected)).toMatchObject({ code: 'ECANCEL' });
  });

  it('in flight: ends with what closed the connection, if the cancel was never acknowledged', async () => {
    const { execution } = execution_();
    const collected = execution.collect();
    void execution.cancel();
    const late = new AseError('ECANCEL_TIMEOUT', 'no acknowledgement');
    execution.fail(late);
    expect(await rejection(collected)).toBe(late);
  });

  it('still queued: never sent, and the reading ends at once', async () => {
    const waiting = execution_({ queued: true });
    const next = waiting.execution[Symbol.asyncIterator]().next();
    await waiting.execution.cancel();
    expect(await rejection(next)).toMatchObject({ code: 'ECANCEL' });

    const collecting = execution_({ queued: true });
    const collected = collecting.execution.collect();
    await collecting.execution.cancel();
    expect(await rejection(collected)).toMatchObject({ code: 'ECANCEL' });

    const unread = execution_({ queued: true });
    await unread.execution.cancel();
    expect(await rejection(unread.execution.collect())).toMatchObject({ code: 'ECANCEL' });
    unread.execution.end(); // the session passing its turn: nothing changes
    expect(unread.control.calls).toEqual(['cancel']);
  });

  it('abort(reason): the reading ends with the reason; the first one counts', async () => {
    const { execution, control } = execution_();
    const collected = execution.collect();
    const timeout = new AseError('ETIMEOUT', 'too slow');
    const first = execution.abort(timeout);
    expect(execution.cancel()).toBe(first);
    expect(control.calls).toEqual(['cancel']);
    control.cancelled.resolve();
    execution.end();
    expect(await rejection(collected)).toBe(timeout);
  });

  it('after the response was read but not all taken: what is left is dropped, ECANCEL', async () => {
    const { execution, control, push } = execution_();
    push(...select(2, 0));
    execution.end();
    const iterator = execution.rows();
    expect(await iterator.next()).toEqual({ done: false, value: { a: 1 } });
    await execution.cancel();
    expect(await rejection(iterator.next())).toMatchObject({ code: 'ECANCEL' });
    // The session is done with the request: there is nothing to ask of it.
    expect(control.calls).toEqual([]);
  });

  it('changes nothing once the reader has seen the end, or after a failure', async () => {
    const { execution, push } = execution_();
    push(...select(1, 0));
    execution.end();
    const result = await execution.collect();
    await execution.cancel();
    expect(result.rows).toEqual([{ a: 1 }]);

    const failed = execution_();
    const failure = new AseError('ESOCKET', 'reset');
    failed.execution.fail(failure);
    await failed.execution.cancel();
    expect(await rejection(failed.execution.collect())).toBe(failure);
  });

  it('after the last event was taken: the reading ends as it would have', async () => {
    const ok = execution_();
    ok.push(...select(1, 0));
    ok.execution.end();
    const iterator = ok.execution.rows();
    expect(await iterator.next()).toEqual({ done: false, value: { a: 1 } });
    await ok.execution.cancel();
    expect(await iterator.next()).toEqual({ done: true, value: undefined });

    const failing = execution_();
    failing.push(raiserror, doneBytes('le', ERROR));
    failing.execution.end();
    const events = failing.execution[Symbol.asyncIterator]();
    await events.next();
    await events.next();
    void failing.execution.cancel();
    expect(await rejection(events.next())).toBeInstanceOf(ServerError);
  });

  it('await using: cancels on the way out, and does nothing once read to the end', async () => {
    const { execution, control, push } = execution_();
    control.cancelled.resolve();
    push(...select(2));
    {
      await using ex = execution;
      const iterator = ex.rows();
      await iterator.next();
    }
    expect(control.calls).toEqual(['cancel']);

    const read = execution_();
    read.push(...select(1, 0));
    read.execution.end();
    {
      await using ex = read.execution;
      expect(await all(ex.rows())).toEqual([{ a: 1 }]);
    }
    expect(read.control.calls).toEqual([]);
  });

  it('cancelled before it is read: reading it throws ECANCEL', async () => {
    const { execution, control } = execution_();
    void execution.cancel();
    control.cancelled.resolve();
    execution.end();
    expect(await rejection(execution.collect())).toMatchObject({ code: 'ECANCEL' });
  });
});

describe('ExecutionStream watch(signal)', () => {
  it('aborting cancels with ECANCEL, the reason as its cause; an aborted signal at once', async () => {
    const { execution, control } = execution_();
    const controller = new AbortController();
    execution.watch(controller.signal);
    const collected = execution.collect();
    expect(control.calls).toEqual([]);
    const reason = new Error('stop');
    controller.abort(reason);
    expect(control.calls).toEqual(['cancel']);
    expect(control.reason).toMatchObject({ code: 'ECANCEL', cause: reason });
    control.cancelled.resolve();
    execution.end();
    expect(await rejection(collected)).toBe(control.reason);

    const late = execution_({ queued: true });
    late.execution.watch(AbortSignal.abort());
    expect(await rejection(late.execution.collect())).toMatchObject({ code: 'ECANCEL' });
  });

  it('still counts after the whole response is in, while events wait to be read', async () => {
    const { execution, control, push } = execution_();
    const controller = new AbortController();
    execution.watch(controller.signal);
    push(...select(3, 0));
    execution.end();
    const iterator = execution.rows();
    expect(await iterator.next()).toEqual({ done: false, value: { a: 1 } });
    controller.abort();
    expect(await rejection(iterator.next())).toMatchObject({ code: 'ECANCEL' });
    // The session was done with the request: nothing to ask of it.
    expect(control.calls).toEqual([]);
  });

  it('stops watching once the reading is over, however it ended', async () => {
    const watching = (signal: AbortSignal): number => getEventListeners(signal, 'abort').length;
    // Each on a signal of its own, its listener taken off; the cancels are counted too.
    const read = execution_();
    const first = new AbortController();
    read.execution.watch(first.signal);
    read.push(...select(1, 0));
    read.execution.end();
    expect(await all(read.execution.rows())).toEqual([{ a: 1 }]);

    const collected = execution_();
    const second = new AbortController();
    collected.execution.watch(second.signal);
    collected.push(...select(1, 0));
    const result = collected.execution.collect();
    collected.execution.end();
    await result;

    const failed = execution_();
    const third = new AbortController();
    failed.execution.watch(third.signal);
    failed.execution.fail(new AseError('ESOCKET', 'reset'));

    const left = execution_();
    const fourth = new AbortController();
    left.execution.watch(fourth.signal);
    left.push(...select(2));
    for await (const _ of left.execution.rows()) break;
    left.control.calls.length = 0;

    for (const controller of [first, second, third, fourth]) {
      expect(watching(controller.signal)).toBe(0);
      controller.abort();
    }
    for (const { control } of [read, collected, failed, left]) expect(control.calls).toEqual([]);
  });
});

describe('ExecutionStream return() (break)', () => {
  it('ends the iteration at once and cancels the request', async () => {
    const { execution, control, push } = execution_({ highWaterMark: 2 });
    push(...select(5));
    let seen = 0;
    for await (const event of execution) {
      if (event.kind === 'row') {
        seen++;
        break;
      }
    }
    expect(seen).toBe(1);
    expect(control.calls).toEqual(['pause', 'resume', 'cancel']);
    push(...select(5, 0)); // dropped
    execution.end();
  });

  it('resolves a waiting next() with done', async () => {
    const { execution } = execution_();
    const iterator = execution[Symbol.asyncIterator]();
    const waiting = iterator.next();
    expect(await iterator.return?.()).toEqual({ done: true, value: undefined });
    expect(await waiting).toEqual({ done: true, value: undefined });
  });

  it('a throw in the loop body cancels too, and the error is the loop body’s', async () => {
    const { execution, control, push } = execution_();
    push(...select(2));
    await expect(async () => {
      for await (const _ of execution.rows()) throw new Error('mine');
    }).rejects.toThrow('mine');
    expect(control.calls).toEqual(['cancel']);
  });
});

/** {@link execution}, under another name: the tests name their result `execution`. */
function execution_(options?: Options): ReturnType<typeof execution> {
  return execution(options);
}
