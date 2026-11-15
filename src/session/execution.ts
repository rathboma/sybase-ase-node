// A streamed request (docs/research/ecosystem.md §2.4, §4.3): the
// Execution `conn.execute()` returns. The session pushes the response's
// tokens in as packets arrive; a ResponseReader turns them into events,
// which wait in a queue for the application. Over `highWaterMark` waiting
// events the session stops reading from the server, and reads again once
// half have been taken: the async iterator is the backpressure. collect()
// takes the events into a ResultCollector instead, as they come, which is
// what `query()` and `callProcedure()` are.

import { AseError, type ServerMessage } from '../errors.ts';
import type { Token } from '../protocol/tokens/decoders.ts';
import type {
  ErrorMode,
  Execution,
  QueryResult,
  ResultEvent,
  RowEvent,
  RowMode,
} from '../result.ts';
import { type OutputParam, ResponseReader, ResultCollector } from './response.ts';

/** `highWaterMark` unless a request says otherwise. */
export const DEFAULT_HIGH_WATER_MARK = 1000;

/** The session's side of a streamed request. */
export interface ExecutionControl {
  /** Stops reading from the server. Does nothing once the request's response has been read. */
  pause(): void;
  /** Reads from the server again. Does nothing once the request's response has been read. */
  resume(): void;
  /**
   * Ends the request early: removes it from the queue if it hasn't
   * started, else ends it on the wire. Resolves once the connection is
   * done with it; never rejects.
   */
  cancel(): Promise<void>;
}

export interface ExecutionOptions<R> {
  readonly rowMode: RowMode;
  readonly highWaterMark: number;
  readonly errors: ErrorMode;
  /** For a procedure call: the result with its output parameters, keyed as the call gave them. */
  readonly finish?: (result: QueryResult<R>, outputs: readonly OutputParam[]) => QueryResult<R>;
}

/** Who reads the execution: its async iterator, `rows()`, or `collect()`. */
type Consumer = 'iterator' | 'rows' | 'collect';

const CONSUMERS: Record<Consumer, string> = {
  iterator: 'as an async iterable',
  rows: 'with rows()',
  collect: 'with collect()',
};

interface Waiter {
  resolve(result: IteratorResult<unknown>): void;
  reject(error: unknown): void;
}

const DONE: IteratorReturnResult<undefined> = Object.freeze({ done: true, value: undefined });

/** Does nothing: for an execution that failed before it reached the session. */
const NO_CONTROL: ExecutionControl = {
  pause() {},
  resume() {},
  cancel: () => Promise.resolve(),
};

export class ExecutionStream<R> implements Execution<R> {
  private readonly options: ExecutionOptions<R>;
  private readonly control: ExecutionControl;
  private readonly reader: ResponseReader;
  /** Waiting events, from {@link head} on; taken ones are cleared. */
  private queue: (ResultEvent<R> | undefined)[] = [];
  private head = 0;
  /** This execution asked the session to stop reading. */
  private paused = false;
  /** The result sets started so far. */
  private resultSets = 0;
  private consumer: Consumer | undefined;
  /** collect()'s: from then on events go here, not to the queue. */
  private collector: ResultCollector | undefined;
  private collecting: PromiseWithResolvers<QueryResult<R>> | undefined;
  /** next() calls waiting for an event: only while the queue is empty. */
  private waiters: Waiter[] = [];
  /** `ended`: the response has been read. `failed`: the request failed, or was cancelled. */
  private state: 'running' | 'ended' | 'failed' = 'running';
  /** For `failed`, why. */
  private failure: unknown;
  private cancelled = false;
  /** The iterator has ended (done, thrown or returned): it has nothing more to give. */
  private finished = false;

  constructor(options: ExecutionOptions<R>, control: ExecutionControl) {
    this.options = options;
    this.control = control;
    this.reader = new ResponseReader(options.rowMode, {
      columns: (columns) => {
        const resultSet = this.resultSets++;
        if (this.collector !== undefined) this.collector.columns(columns);
        else this.enqueue({ kind: 'columns', resultSet, columns });
      },
      row: (row) => {
        if (this.collector !== undefined) this.collector.row(row);
        else this.enqueue({ kind: 'row', resultSet: this.resultSets - 1, row: row as R });
      },
      done: (done) => {
        if (this.collector !== undefined) this.collector.done(done);
        else this.enqueue(done);
      },
      message: (message) => {
        if (this.collector === undefined) this.enqueue({ kind: 'message', message });
      },
      returnStatus: (value) => {
        if (this.collector !== undefined) this.collector.returnStatus(value);
        else this.enqueue({ kind: 'returnStatus', value });
      },
    });
  }

  /** An execution that failed before it was sent: every way of reading it fails with `error`. */
  static failed<R>(error: unknown): ExecutionStream<R> {
    const execution = new ExecutionStream<R>(
      { rowMode: 'object', highWaterMark: DEFAULT_HIGH_WATER_MARK, errors: 'throw' },
      NO_CONTROL,
    );
    execution.fail(error);
    return execution;
  }

  get messages(): readonly ServerMessage[] {
    return this.reader.messages;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.cancel();
  }

  // The session's side.

  /** A token of the response. Ignored once cancelled. */
  push(token: Token): void {
    if (this.state === 'running' && !this.cancelled) this.reader.push(token);
  }

  /** The whole response has been read. */
  end(): void {
    if (this.state !== 'running') return;
    this.state = 'ended';
    if (this.collecting !== undefined) this.settleCollect();
    else this.wake();
  }

  /** The request failed with `error`: before it was sent, or while its response was read. */
  fail(error: unknown): void {
    if (this.state !== 'running') return;
    this.state = 'failed';
    this.failure = error;
    this.collecting?.reject(error);
    this.wake();
  }

  // The application's side.

  [Symbol.asyncIterator](): AsyncIterableIterator<ResultEvent<R>> {
    this.claim('iterator');
    // The events carry the messages: keeping them all too would grow with
    // a script's output (a `print` loop). The errors stay, for the end.
    this.reader.keepErrorsOnly();
    return this.iterator<ResultEvent<R>>();
  }

  rows(): AsyncIterableIterator<R> {
    this.claim('rows');
    return this.iterator<R>();
  }

  collect(): Promise<QueryResult<R>> {
    try {
      return this.startCollecting();
    } catch (error) {
      // Resuming reads runs the session's work in this call, its close
      // listeners included: what they throw rejects, as a promise should.
      return Promise.reject(error);
    }
  }

  private startCollecting(): Promise<QueryResult<R>> {
    this.claim('collect');
    if (this.state === 'failed') return Promise.reject(this.failure);
    const collector = new ResultCollector();
    for (let i = this.head; i < this.queue.length; i++) {
      const event = this.queue[i] as ResultEvent<R>;
      switch (event.kind) {
        case 'columns':
          collector.columns(event.columns);
          break;
        case 'row':
          collector.row(event.row);
          break;
        case 'done':
          collector.done(event);
          break;
        case 'returnStatus':
          collector.returnStatus(event.value);
          break;
        default:
        // Messages: the reader has them.
      }
    }
    this.clearQueue();
    this.collector = collector;
    this.collecting = Promise.withResolvers();
    const { promise } = this.collecting;
    if (this.state === 'ended') this.settleCollect();
    else this.unpause();
    return promise;
  }

  cancel(): Promise<void> {
    if (!this.cancelled) {
      this.cancelled = true;
      // What the application hasn't seen the end of ends with ECANCEL,
      // unless the request had already failed by itself, or the whole
      // response is in and taken (its end, or error, is what's left).
      const seen =
        this.finished ||
        this.state === 'failed' ||
        (this.state === 'ended' && (this.collecting !== undefined || this.nothingLeftToRead()));
      this.clearQueue();
      if (!seen) {
        this.state = 'failed';
        this.failure = new AseError('ECANCEL', 'the request was cancelled');
        this.collecting?.reject(this.failure);
        this.wake();
      }
      this.unpause();
    }
    return this.control.cancel();
  }

  /** Nothing waits that the reader would get: no event, or for `rows()` no row. */
  private nothingLeftToRead(): boolean {
    for (let i = this.head; i < this.queue.length; i++) {
      if (this.consumer !== 'rows' || this.queue[i]?.kind === 'row') return false;
    }
    return true;
  }

  private iterator<T>(): AsyncIterableIterator<T> {
    const next = (): Promise<IteratorResult<T>> => this.next() as Promise<IteratorResult<T>>;
    const stop = (): Promise<IteratorResult<T>> => this.stop() as Promise<IteratorResult<T>>;
    return {
      next,
      return: stop,
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  }

  private claim(consumer: Consumer): void {
    if (this.consumer !== undefined) {
      throw new TypeError(
        `this Execution is already being read ${CONSUMERS[this.consumer]}: it can be read only once`,
      );
    }
    this.consumer = consumer;
  }

  /** The iterators' next(). */
  private next(): Promise<IteratorResult<unknown>> {
    if (this.finished) return Promise.resolve(DONE);
    const rowsOnly = this.consumer === 'rows';
    while (this.head < this.queue.length) {
      const event = this.queue[this.head] as ResultEvent<R>;
      this.queue[this.head] = undefined;
      this.head += 1;
      if (this.head === this.queue.length) this.clearQueue();
      else if (this.head >= 1024 && this.head * 2 >= this.queue.length) {
        this.queue = this.queue.slice(this.head);
        this.head = 0;
      }
      this.resumeIfDrained();
      if (rowsOnly && event.kind !== 'row') continue;
      return Promise.resolve(this.value(event));
    }
    if (this.state === 'running') {
      return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
    }
    this.finished = true;
    const error = this.endError();
    return error === undefined ? Promise.resolve(DONE) : Promise.reject(error);
  }

  /** The iterators' return(): `break` in `for await`. Cancels the request if it is still going. */
  private stop(): Promise<IteratorResult<unknown>> {
    if (!this.finished) {
      this.finished = true;
      const waiters = this.waiters;
      this.waiters = [];
      for (const waiter of waiters) waiter.resolve(DONE);
      // TODO(#32): cancel() sends an attention and drains to its ack; until then the
      // session reads the rest of the response and discards it.
      void this.cancel();
    }
    return Promise.resolve(DONE);
  }

  private enqueue(event: ResultEvent<R>): void {
    if (this.finished || (this.consumer === 'rows' && event.kind !== 'row')) return;
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter.resolve(this.value(event));
      return;
    }
    this.queue.push(event);
    if (!this.paused && this.queue.length - this.head > this.options.highWaterMark) {
      this.paused = true;
      this.control.pause();
    }
  }

  private value(event: ResultEvent<R>): IteratorResult<unknown> {
    return { done: false, value: this.consumer === 'rows' ? (event as RowEvent<R>).row : event };
  }

  /** Reads from the server again once half the waiting events have been taken. */
  private resumeIfDrained(): void {
    if (
      this.paused &&
      this.queue.length - this.head <= Math.floor(this.options.highWaterMark / 2)
    ) {
      this.unpause();
    }
  }

  private unpause(): void {
    if (!this.paused) return;
    this.paused = false;
    this.control.resume();
  }

  private clearQueue(): void {
    this.queue = [];
    this.head = 0;
  }

  /**
   * The request is over and the queue empty: the waiting next() calls end,
   * the first with the request's error, if any.
   */
  private wake(): void {
    if (this.waiters.length === 0) return;
    const [first, ...rest] = this.waiters;
    this.waiters = [];
    this.finished = true;
    const error = this.endError();
    if (error === undefined) first?.resolve(DONE);
    else first?.reject(error);
    for (const waiter of rest) waiter.resolve(DONE);
  }

  /** What the iterator ends with: the failure, or the server's error unless reporting errors. */
  private endError(): unknown {
    if (this.state === 'failed') return this.failure;
    return this.options.errors === 'throw' ? this.reader.error() : undefined;
  }

  private settleCollect(): void {
    const collecting = this.collecting as PromiseWithResolvers<QueryResult<R>>;
    try {
      const collector = this.collector as ResultCollector;
      let result = collector.result<R>(this.reader.messages);
      const { finish, errors } = this.options;
      if (finish !== undefined) result = finish(result, this.reader.outputParams);
      const error = errors === 'throw' ? this.reader.error(result) : undefined;
      if (error === undefined) collecting.resolve(result);
      else collecting.reject(error);
    } catch (error) {
      collecting.reject(error);
    }
  }
}
