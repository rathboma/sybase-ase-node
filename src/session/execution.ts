// A streamed request (docs/research/ecosystem.md §2.4, §4.3): the
// Execution `conn.execute()` returns. The session pushes the response's
// tokens in as packets arrive; a ResponseReader turns them into events,
// which wait in a queue for the application. Over `highWaterMark` waiting
// events the session stops reading from the server, and reads again once
// half have been taken: the async iterator is the backpressure. collect()
// takes the events into a ResultCollector instead, as they come, which is
// what `query()` and `callProcedure()` are. A cancel (cancel(), leaving the
// loop, a timeout, an aborted signal) drops what waits and asks the session
// to stop the request; the reading then ends with the cancel's error once
// the connection is ready for the next request (M6.2).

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
import { noop } from '../util.ts';
import { abortError, onAbort } from './abort.ts';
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
   * Ends the request early, with `reason`. One that hasn't been sent is
   * taken out of the queue: returns `undefined`, and the execution fails
   * itself. One in flight is cancelled on the wire (an attention, 03 §8):
   * returns a promise that resolves once the connection is done with it
   * and never rejects; by then the session has failed the execution, with
   * `reason` or with what closed the connection meanwhile.
   */
  cancel(reason: AseError): Promise<void> | undefined;
}

export interface ExecutionOptions<R, T extends QueryResult<R> = QueryResult<R>> {
  readonly rowMode: RowMode;
  readonly highWaterMark: number;
  readonly errors: ErrorMode;
  /** For a procedure call: the result with its output parameters, keyed as the call gave them. */
  readonly finish?: (result: QueryResult<R>, outputs: readonly OutputParam[]) => T;
}

/** Who reads the execution: its async iterator, `rows()`, or `collect()`. */
type Consumer = 'iterator' | 'rows' | 'collect';

const CONSUMERS: Record<Consumer, string> = {
  iterator: 'as an async iterable',
  rows: 'with rows()',
  collect: 'with collect()',
};

interface Waiter {
  resolve(result: IteratorResult<unknown> | Promise<IteratorResult<unknown>>): void;
  reject(error: unknown): void;
}

const DONE: IteratorReturnResult<undefined> = Object.freeze({ done: true, value: undefined });

/** Does nothing: for an execution that failed before it reached the session. */
const NO_CONTROL: ExecutionControl = {
  pause() {},
  resume() {},
  cancel: () => undefined,
};

/**
 * `T` is what `collect()` resolves with: a {@link QueryResult}, or more
 * when the options' `finish` makes more of it (a procedure's result).
 */
export class ExecutionStream<R, T extends QueryResult<R> = QueryResult<R>> implements Execution<R> {
  private readonly options: ExecutionOptions<R, T>;
  private control: ExecutionControl;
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
  private collecting: PromiseWithResolvers<T> | undefined;
  /** next() calls waiting for an event: only while the queue is empty. */
  private waiters: Waiter[] = [];
  /** `ended`: the response has been read. `failed`: the request failed, or was cancelled. */
  private state: 'running' | 'ended' | 'failed' = 'running';
  /** For `failed`, why. */
  private failure: unknown;
  /** Cancelled while the request was running, with this: its tokens are dropped from then on. */
  private cancelled: AseError | undefined;
  /** {@link abort}'s promise, once called: the connection is done with the request. */
  private stopping: Promise<void> | undefined;
  /** Stops watching the request's signal: set while there is something left to read. */
  private unwatch: (() => void) | undefined;
  /** The iterator has ended (done, thrown or returned): it has nothing more to give. */
  private finished = false;
  private readonly over = Promise.withResolvers<void>();
  /** What the end of the reading waits for besides the request: {@link holdReadingUntil}. */
  private holding: Promise<void> | undefined;

  constructor(options: ExecutionOptions<R, T>, control: ExecutionControl) {
    this.options = options;
    this.control = control;
    this.reader = new ResponseReader(options.rowMode, {
      columns: (columns, compute) => {
        const resultSet = this.resultSets++;
        if (this.collector !== undefined) this.collector.columns(columns, compute);
        else this.enqueue({ kind: 'columns', resultSet, columns, ...(compute && { compute }) });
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

  /**
   * Resolves once the connection is done with the request: its response
   * read, or the request failed or was cancelled; whatever of it the
   * reader hasn't taken yet waits here. Never rejects.
   */
  get settled(): Promise<void> {
    return this.over.promise;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.cancel();
  }

  // The session's side.

  /**
   * Hands an execution made before its request had a connection (`pool.execute()`)
   * to the session that runs it: from now on `control` pauses, resumes and
   * cancels it. Until then, the control it was made with stands in.
   */
  attach(control: ExecutionControl): void {
    this.control = control;
  }

  /**
   * The reading ends (the loop's last step, `collect()`, `cancel()`, leaving
   * the loop) only once `promise` has settled too: a pooled execution's
   * connection going back to the pool, so a caller that has read it to
   * the end finds the connection free.
   */
  holdReadingUntil(promise: Promise<void>): void {
    this.holding = promise.then(noop, noop);
  }

  /** `value`, once whatever {@link holdReadingUntil} named has settled. */
  private held<V>(value: V): Promise<V> {
    return this.holding === undefined ? Promise.resolve(value) : this.holding.then(() => value);
  }

  /** Rejects with `error`, once whatever {@link holdReadingUntil} named has settled. */
  private async heldThrow(error: unknown): Promise<never> {
    if (this.holding !== undefined) await this.holding;
    throw error;
  }

  /**
   * Cancels the execution when `signal` aborts, at once if it already
   * has: for as long as the reader has something left to get, which can
   * be after the whole response is in.
   */
  watch(signal: AbortSignal): void {
    if (this.state === 'failed' || this.finished) return;
    const unwatch = onAbort(signal, () => void this.abort(abortError(signal)));
    // Unless that was the end of it already.
    if (this.stopping === undefined) this.unwatch = unwatch;
  }

  /** A token of the response. Ignored once cancelled. */
  push(token: Token): void {
    if (this.state === 'running' && this.cancelled === undefined) this.reader.push(token);
  }

  /**
   * The connection is done with the request, its whole response read. One
   * cancelled meanwhile fails with the cancel's reason all the same: the
   * events dropped since then are gone.
   */
  end(): void {
    if (this.state !== 'running') return;
    if (this.cancelled !== undefined) {
      this.fail(this.cancelled);
      return;
    }
    this.state = 'ended';
    this.over.resolve();
    if (this.collecting !== undefined) this.settleCollect();
    else this.wake();
  }

  /** The request failed with `error`: before it was sent, or while its response was read. */
  fail(error: unknown): void {
    if (this.state !== 'running') return;
    this.state = 'failed';
    this.failure = error;
    this.over.resolve();
    this.release();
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

  collect(): Promise<T> {
    let collecting: Promise<T>;
    try {
      collecting = this.startCollecting();
    } catch (error) {
      // Resuming reads runs the session's work in this call, its close
      // listeners included: what they throw rejects, as a promise should.
      return Promise.reject(error);
    }
    return collecting.then(
      (result) => this.held(result),
      (error: unknown) => this.heldThrow(error),
    );
  }

  private startCollecting(): Promise<T> {
    this.claim('collect');
    if (this.state === 'failed') return Promise.reject(this.failure);
    const collector = new ResultCollector();
    for (let i = this.head; i < this.queue.length; i++) {
      const event = this.queue[i] as ResultEvent<R>;
      switch (event.kind) {
        case 'columns':
          collector.columns(event.columns, event.compute);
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
    const stopping = this.abort(new AseError('ECANCEL', 'the request was cancelled'));
    return this.holding === undefined ? stopping : stopping.then(() => this.held(undefined));
  }

  /**
   * {@link cancel}, with the error the reading ends with: a timeout's
   * `ETIMEOUT`, an aborted signal's `ECANCEL`. The first call counts.
   */
  abort(reason: AseError): Promise<void> {
    if (this.stopping !== undefined) return this.stopping;
    this.release();
    if (this.state !== 'running') {
      // The connection is done with the request already. What waits is
      // dropped and the reading ends with `reason`, unless the reader has
      // all it would get: then it ends as it would have, with the
      // request's own error if it had one.
      const seen =
        this.finished ||
        this.state === 'failed' ||
        this.collecting !== undefined ||
        this.nothingLeftToRead();
      this.clearQueue();
      if (!seen) {
        this.state = 'failed';
        this.failure = reason;
      }
      this.stopping = Promise.resolve();
      return this.stopping;
    }
    this.cancelled = reason;
    this.clearQueue();
    // First what has already arrived, which may be the rest of the
    // response: then there is nothing left to cancel on the wire.
    this.unpause();
    const over = this.control.cancel(reason);
    if (over === undefined) {
      // Never sent.
      this.fail(reason);
      this.stopping = Promise.resolve();
    } else {
      // The session fails the execution once the server has acknowledged.
      this.stopping = over;
    }
    return this.stopping;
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
    const stop = async (): Promise<IteratorResult<T>> => {
      const step = (await this.stop()) as IteratorResult<T>;
      // A pooled execution: the cancel, then the connection back, first.
      if (this.holding !== undefined) await this.held(undefined);
      return step;
    };
    return {
      next,
      return: stop,
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  }

  /** A reader has taken it: iterating it, `rows()` or `collect()`. */
  get claimed(): boolean {
    return this.consumer !== undefined;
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
    this.release();
    const error = this.endError();
    return error === undefined ? this.held(DONE) : this.heldThrow(error);
  }

  /** The iterators' return(): `break` in `for await`. Cancels the request if it is still going. */
  private stop(): Promise<IteratorResult<unknown>> {
    if (!this.finished) {
      this.finished = true;
      this.release();
      const waiters = this.waiters;
      this.waiters = [];
      for (const waiter of waiters) waiter.resolve(DONE);
      // The loop goes on at once; the request after it waits for the cancel.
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
    this.release();
    const error = this.endError();
    // The end of the reading: once what it is held for has settled.
    if (error === undefined) first?.resolve(this.held(DONE));
    else first?.resolve(this.heldThrow(error));
    for (const waiter of rest) waiter.resolve(this.held(DONE));
  }

  /** What the iterator ends with: the failure, or the server's error unless reporting errors. */
  private endError(): unknown {
    if (this.state === 'failed') return this.failure;
    return this.options.errors === 'throw' ? this.reader.error() : undefined;
  }

  /** The reading is over, or has been cancelled: the signal has nothing left to stop. */
  private release(): void {
    this.unwatch?.();
    this.unwatch = undefined;
  }

  private settleCollect(): void {
    this.release();
    const collecting = this.collecting as PromiseWithResolvers<T>;
    try {
      const collector = this.collector as ResultCollector;
      const collected = collector.result<R>(this.reader.messages);
      const { finish, errors } = this.options;
      // Without `finish`, T is QueryResult<R>: the default, the only one
      // the session asks for without one.
      const result =
        finish === undefined ? (collected as T) : finish(collected, this.reader.outputParams);
      const error = errors === 'throw' ? this.reader.error(result) : undefined;
      if (error === undefined) collecting.resolve(result);
      else collecting.reject(error);
    } catch (error) {
      collecting.reject(error);
    }
  }
}
