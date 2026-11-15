// The Execution behind conn.execute() (M6.1, docs/research/ecosystem.md
// §2.4, §4.3), with a fake session: events in order, the backpressure
// thresholds, the end of the stream, errors, cancel and the single reader.

import { describe, expect, it } from 'vitest';
import { AseError, ServerError } from '../../../src/errors.ts';
import { DoneStatus } from '../../../src/protocol/tokens/done.ts';
import {
  createParseContext,
  TokenStreamParser,
} from '../../../src/protocol/tokens/token-stream-parser.ts';
import type { ErrorMode, ResultEvent, Row } from '../../../src/result.ts';
import { type ExecutionControl, ExecutionStream } from '../../../src/session/execution.ts';
import {
  doneBytes,
  eedBytes,
  type ResultColumn,
  returnStatusBytes,
  rowBytes,
  rowFmt2Bytes,
  strictDecoders,
} from '../../helpers/tokens.ts';

const { MORE, COUNT, ERROR, INXACT } = DoneStatus;
const A: ResultColumn[] = [{ name: 'a', type: 'int' }];

/** A fake session: records what the execution asks of it. */
class FakeControl implements ExecutionControl {
  readonly calls: string[] = [];
  readonly cancelled = Promise.withResolvers<void>();
  pause(): void {
    this.calls.push('pause');
  }
  resume(): void {
    this.calls.push('resume');
  }
  cancel(): Promise<void> {
    this.calls.push('cancel');
    return this.cancelled.promise;
  }
}

interface Options {
  highWaterMark?: number;
  errors?: ErrorMode;
}

function execution({ highWaterMark = 1000, errors = 'throw' }: Options = {}): {
  execution: ExecutionStream<Row>;
  control: FakeControl;
  push(...tokens: Buffer[]): void;
} {
  const control = new FakeControl();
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

const raiserror = eedBytes('le', { number: 50000, severity: 16, message: 'boom', line: 1 });

async function all<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) items.push(item);
  return items;
}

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
      { kind: 'done', rowCount: 2, more: true, error: false, inTransaction: false },
      { kind: 'message', message: expect.objectContaining({ message: 'hi', severity: 10 }) },
      { kind: 'done', more: true, error: false, inTransaction: false },
      { kind: 'returnStatus', value: 7 },
      { kind: 'columns', resultSet: 1, columns: [expect.objectContaining({ name: 'a' })] },
      { kind: 'row', resultSet: 1, row: { a: 1 } },
      { kind: 'done', rowCount: 1, more: false, error: false, inTransaction: true },
    ]);
    // The events carried it: an iterator's execution keeps the errors only.
    expect(execution.messages).toEqual([]);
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
    expect((await third).value).toMatchObject({ kind: 'done', rowCount: 1 });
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
    const control = new FakeControl();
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
  it('drops what waits; the iteration then throws ECANCEL; asks the session to stop', async () => {
    const { execution, control, push } = execution_({ highWaterMark: 1 });
    push(...select(3));
    const iterator = execution[Symbol.asyncIterator]();
    await iterator.next();
    const cancelled = execution.cancel();
    expect(control.calls).toEqual(['pause', 'resume', 'cancel']);
    push(...select(3, 0)); // the rest of the response: dropped
    const error = await rejection(iterator.next());
    expect(error).toMatchObject({ code: 'ECANCEL' });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });

    let settled = false;
    void cancelled.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false); // until the session is done with the request
    control.cancelled.resolve();
    await cancelled;
    execution.end();
  });

  it('rejects a waiting reader and a pending collect() with ECANCEL', async () => {
    const { execution } = execution_();
    const waiting = execution[Symbol.asyncIterator]().next();
    void execution.cancel();
    expect(await rejection(waiting)).toMatchObject({ code: 'ECANCEL' });

    const other = execution_().execution;
    const collected = other.collect();
    void other.cancel();
    expect(await rejection(collected)).toMatchObject({ code: 'ECANCEL' });
  });

  it('after the response was read but not all taken: what is left is dropped, ECANCEL', async () => {
    const { execution, push } = execution_();
    push(...select(2, 0));
    execution.end();
    const iterator = execution.rows();
    expect(await iterator.next()).toEqual({ done: false, value: { a: 1 } });
    void execution.cancel();
    expect(await rejection(iterator.next())).toMatchObject({ code: 'ECANCEL' });
  });

  it('changes nothing once the reader has seen the end, or after a failure', async () => {
    const { execution, control, push } = execution_();
    push(...select(1, 0));
    execution.end();
    const result = await execution.collect();
    control.cancelled.resolve();
    await execution.cancel();
    expect(result.rows).toEqual([{ a: 1 }]);

    const failed = execution_();
    const failure = new AseError('ESOCKET', 'reset');
    failed.execution.fail(failure);
    void failed.execution.cancel();
    expect(await rejection(failed.execution.collect())).toBe(failure);
  });

  it('after the last event was taken: the reading ends as it would have', async () => {
    const ok = execution_();
    ok.push(...select(1, 0));
    ok.execution.end();
    const iterator = ok.execution.rows();
    expect(await iterator.next()).toEqual({ done: false, value: { a: 1 } });
    ok.control.cancelled.resolve();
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
    read.control.cancelled.resolve();
    read.push(...select(1, 0));
    read.execution.end();
    {
      await using ex = read.execution;
      expect(await all(ex.rows())).toEqual([{ a: 1 }]);
    }
    expect(read.control.calls).toEqual(['cancel']);
  });

  it('cancelled before it is read: reading it throws ECANCEL', async () => {
    const { execution } = execution_();
    void execution.cancel();
    expect(await rejection(execution.collect())).toMatchObject({ code: 'ECANCEL' });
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
