// The Execution `pool.execute()` returns (M8.2): the caller's at once,
// while its request still waits for a connection. Once the pool has one,
// the request runs as `connection.execute()` there, and this forwards to
// that execution; the connection goes back to the pool once it is done
// with the request, and the reading's end waits for that, so a caller that
// read it to the end finds the connection free. Until then a cancel (the
// signal's too) stops waiting for a connection, and the request is never
// sent.

import { AseError, type ServerMessage } from '../errors.ts';
import type { Execution, QueryResult, ResultEvent } from '../result.ts';
import { abortError, onAbort } from '../session/abort.ts';
import { type Consumer, ExecutionStream, readingTwice } from '../session/execution.ts';

const DONE: IteratorReturnResult<undefined> = Object.freeze({ done: true, value: undefined });

/** The messages before the request has run: none. */
const NO_MESSAGES: readonly ServerMessage[] = Object.freeze([]);

export class DeferredExecution<R> implements Execution<R> {
  /** Aborts when the request stops waiting for a connection: cancelled before it had one. */
  readonly waiting: AbortSignal;
  private readonly stopWaiting = new AbortController();
  /** The execution forwarded to, once there is one. */
  private inner: ExecutionStream<R> | undefined;
  private readonly started = Promise.withResolvers<ExecutionStream<R>>();
  /** What the reading's end waits for besides the request: the connection back in the pool. */
  private released: Promise<void> = Promise.resolve();
  private consumer: Consumer | undefined;
  /** The inner execution's iterator, for an iterating reader, once there is an inner one. */
  private iterating: AsyncIterator<unknown> | undefined;
  /** collect()'s promise, before there is an inner execution. */
  private collecting: PromiseWithResolvers<QueryResult<R>> | undefined;
  /** The loop was left before the request had a connection: its waiting next() calls end. */
  private returned = false;
  /** Stops watching the signal: set until the request has a connection. */
  private unwatch: (() => void) | undefined;

  constructor(signal: AbortSignal | undefined) {
    this.waiting = this.stopWaiting.signal;
    if (signal !== undefined) {
      const unwatch = onAbort(signal, () => this.stop(abortError(signal)));
      // Unless that was the end of it already.
      if (this.inner === undefined) this.unwatch = unwatch;
    }
  }

  /**
   * The request's execution on the connection it got: this forwards to it
   * from now on. `released` settles once the connection is back in the
   * pool. Ignored once this has stopped (cancelled, or failed).
   */
  start(inner: ExecutionStream<R>, released: Promise<void>): void {
    if (this.inner !== undefined) return;
    this.unwatch?.();
    this.unwatch = undefined;
    this.inner = inner;
    this.released = released.then(
      () => {},
      () => {},
    );
    // A reader that came first takes it now, before any of its response.
    if (this.consumer === 'iterator') this.iterating = inner[Symbol.asyncIterator]();
    else if (this.consumer === 'rows') this.iterating = inner.rows();
    else if (this.consumer === 'collect') {
      const collecting = this.collecting as PromiseWithResolvers<QueryResult<R>>;
      collecting.resolve(inner.collect());
    }
    this.started.resolve(inner);
  }

  /** It failed before it had a connection: reading it fails with `error`. */
  fail(error: unknown): void {
    this.start(ExecutionStream.failed<R>(error), Promise.resolve());
  }

  /** The running execution's messages; none (a fresh read is needed) until it runs. */
  get messages(): readonly ServerMessage[] {
    return this.inner?.messages ?? NO_MESSAGES;
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<ResultEvent<R>> {
    this.claim('iterator');
    if (this.inner !== undefined) this.iterating = this.inner[Symbol.asyncIterator]();
    return this.iterator<ResultEvent<R>>();
  }

  rows(): AsyncIterableIterator<R> {
    this.claim('rows');
    if (this.inner !== undefined) this.iterating = this.inner.rows();
    return this.iterator<R>();
  }

  collect(): Promise<QueryResult<R>> {
    try {
      this.claim('collect');
    } catch (error) {
      return Promise.reject(error);
    }
    let collecting: Promise<QueryResult<R>>;
    if (this.inner !== undefined) collecting = this.inner.collect();
    else {
      this.collecting = Promise.withResolvers();
      collecting = this.collecting.promise;
    }
    return this.afterRelease(collecting);
  }

  cancel(): Promise<void> {
    if (this.inner === undefined) {
      this.stop(new AseError('ECANCEL', 'the request was cancelled'));
      return Promise.resolve();
    }
    return this.inner.cancel().then(() => this.released);
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.cancel();
  }

  /** Stops waiting for a connection, and fails with `reason`. */
  private stop(reason: AseError): void {
    if (this.inner !== undefined) return;
    this.stopWaiting.abort(reason);
    this.fail(reason);
  }

  private claim(consumer: Consumer): void {
    if (this.consumer !== undefined) throw readingTwice(this.consumer);
    this.consumer = consumer;
  }

  /** `promise`'s outcome, once the connection is back in the pool. */
  private afterRelease<V>(promise: Promise<V>): Promise<V> {
    return promise.then(
      async (value) => {
        await this.released;
        return value;
      },
      async (error: unknown) => {
        await this.released;
        throw error;
      },
    );
  }

  private iterator<V>(): AsyncIterableIterator<V> {
    const next = async (): Promise<IteratorResult<V>> => {
      if (this.iterating === undefined) await this.started.promise;
      if (this.returned) return DONE;
      const iterating = this.iterating as AsyncIterator<V>;
      const step = iterating.next();
      // The last step: once the connection is back.
      return step.then(
        async (result) => {
          if (result.done === true) await this.released;
          return result;
        },
        async (error: unknown) => {
          await this.released;
          throw error;
        },
      );
    };
    const stop = async (): Promise<IteratorResult<V>> => {
      // `break` before there was a connection: never sent, and the
      // next() calls waiting end as the loop does.
      if (this.iterating === undefined) {
        this.returned = true;
        await this.cancel();
      }
      const iterating = this.iterating as AsyncIterator<V> | undefined;
      const step = (await iterating?.return?.()) ?? DONE;
      // The cancel, then the connection back, first.
      await this.released;
      return step as IteratorResult<V>;
    };
    return {
      next,
      return: stop,
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  }
}
