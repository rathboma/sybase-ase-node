// A streamed request's turn on the session (M6.1, M6.2, D50, D51): the
// execution its response streams into, and the session's side of it. It
// pauses and resumes reading for the execution, cancels the request when
// the execution asks (before its send: it is never sent; in flight: an
// attention), times it out without counting the time reading is paused,
// and sends its messages one after the other. The session queues it,
// runs it in its turn (Session.stream) and settles it.

import { AseError } from '../errors.ts';
import type { Token } from '../protocol/tokens/decoders.ts';
import type { QueryResult } from '../result.ts';
import type { TypeMapping } from '../types/type-options.ts';
import { Deadline } from './deadline.ts';
import { type ExecutionControl, type ExecutionOptions, ExecutionStream } from './execution.ts';
import type { OutputParam } from './response.ts';
import type { ResultOptions } from './types.ts';

/**
 * Queues a request on the session, to stream its response into the
 * execution returned (Session.stream): what the request modules
 * (statements.ts, batch.ts) send their requests with. `encode` builds the
 * message, or a batch's messages, when the request's turn comes.
 */
export type RequestStreamer = <R, T extends QueryResult<R> = QueryResult<R>>(
  encode: () => Uint8Array | readonly Uint8Array[],
  sql: string | undefined,
  options: ResultOptions,
  hooks?: StreamHooks<R, T>,
) => ExecutionStream<R, T>;

/** What a request streamed by the session ({@link RequestStreamer}) does besides streaming its response. */
export interface StreamHooks<R, T extends QueryResult<R> = QueryResult<R>> {
  /** Makes the result `collect()` resolves with (a procedure's output parameters). */
  readonly finish?: ((result: QueryResult<R>, outputs: readonly OutputParam[]) => T) | undefined;
  /** Hears each token of the response before the execution does. */
  readonly observe?: ((token: Token) => void) | undefined;
  /**
   * Hears once that the connection is done with the request: with
   * `undefined` when its response was read to the end, else what failed
   * it (never sent, cancelled, the connection lost).
   */
  readonly settled?: ((error: unknown) => void) | undefined;
  /** Sends a batch's messages (`executeMany()`). */
  readonly batch?: BatchHooks | undefined;
}

/** How the session sends a batch's messages. */
export interface BatchHooks {
  /** Sees each token of the responses, before the execution. */
  observe(token: Token): void;
  /** Before message `index` is sent: false sends no more. */
  proceed(index: number): boolean;
}

/** What a turn needs of its session. */
export interface TurnHost {
  /** `turn`'s message has been sent and its response is being read. */
  inFlight(turn: Turn): boolean;
  /** Stops reading from the server. */
  pauseReading(): void;
  /** Reads from the server again. */
  resumeReading(): void;
  /** Cancels `turn`'s request on the wire: an attention (03 §8). */
  interrupt(turn: Turn, reason: AseError): void;
  /**
   * Set once the connection is closing or going back to its pool: what an
   * execution that would pause is cancelled with instead (D50), if nobody
   * reads it.
   */
  unreadReason(): AseError | undefined;
  /** With {@link unreadReason}: executions a reader has taken are cancelled too. */
  abandonClaimed(): boolean;
  /** Sends one message of `turn` and resolves once its response has been read. */
  send(
    payload: Uint8Array,
    onToken: (token: Token) => void,
    types: TypeMapping,
    turn: Turn,
  ): Promise<void>;
}

/** A turn as the session sees it while it runs. */
export interface Turn {
  /** Reading its response is paused until its reader takes more. */
  readonly paused: boolean;
  /** No reader has taken its execution yet (D50). */
  readonly unread: boolean;
  /** Cancels its execution with `reason`; resolves once the connection is done with it. */
  abort(reason: AseError): Promise<void>;
}

export class RequestTurn<R, T extends QueryResult<R> = QueryResult<R>> implements Turn {
  /** The execution the response streams into. */
  readonly execution: ExecutionStream<R, T>;
  private readonly host: TurnHost;
  /** Its message has been sent (or was about to be, when encoding it failed). */
  private started = false;
  /** Cancelled, with what it then fails with: not to be sent if it hasn't been. */
  private cancelledWith: AseError | undefined;
  /** Settles once the connection is done with it. */
  private readonly over = Promise.withResolvers<void>();
  private isPaused = false;
  /** The request timeout, counted from the first send, paused while reading is (D51). */
  private readonly deadline: Deadline | undefined;

  /** `timeoutMs`: the request timeout, 0 for none. */
  constructor(host: TurnHost, options: ExecutionOptions<R, T>, timeoutMs: number) {
    this.host = host;
    this.deadline =
      timeoutMs > 0
        ? new Deadline(timeoutMs, () => {
            const took = `the request took over ${timeoutMs} ms and was cancelled`;
            void this.abort(new AseError('ETIMEOUT', took));
          })
        : undefined;
    const control: ExecutionControl = {
      pause: () => this.pause(),
      resume: () => this.resume(),
      cancel: (reason) => this.cancel(reason),
    };
    this.execution = new ExecutionStream<R, T>(options, control);
  }

  get paused(): boolean {
    return this.isPaused;
  }

  get unread(): boolean {
    return !this.execution.claimed;
  }

  /** What it was cancelled with, if it was. */
  get cancelled(): AseError | undefined {
    return this.cancelledWith;
  }

  abort(reason: AseError): Promise<void> {
    return this.execution.abort(reason);
  }

  /**
   * Its turn has come: false if it was cancelled before, and is not to be
   * sent. From here on a cancel goes on the wire.
   */
  begin(): boolean {
    if (this.cancelledWith !== undefined) return false;
    this.started = true;
    return true;
  }

  /**
   * Sends `payloads` one after the other, each once the response to the
   * one before has been read, while `proceed(index)` says to go on;
   * `onToken` hears each token of the responses. The timeout counts from
   * the first send. Rejects with the cancel's reason if it is cancelled
   * between two.
   */
  async send(
    payloads: readonly Uint8Array[],
    onToken: (token: Token) => void,
    types: TypeMapping,
    proceed?: (index: number) => boolean,
  ): Promise<void> {
    try {
      // A batch's next message goes out with reading as the last one
      // left it: the channel resumes the transport at a response's end,
      // so a batch read through pauses would need to pause it again
      // here. executeMany collects, so it never pauses (D51).
      for (const [index, payload] of payloads.entries()) {
        // Cancelled since its turn began (by the debug hook on hearing
        // of it, or during the message before): not sent after all.
        if (this.cancelledWith !== undefined) throw this.cancelledWith;
        if (proceed !== undefined && !proceed(index)) break;
        const response = this.host.send(payload, onToken, types, this);
        this.deadline?.start();
        await response;
      }
    } finally {
      this.deadline?.clear();
    }
  }

  /** The connection is done with it, its response read: the execution ends. */
  end(): void {
    this.over.resolve();
    this.execution.end();
  }

  /** The connection is done with it, and it failed with `error`. */
  fail(error: unknown): void {
    this.over.resolve();
    this.execution.fail(error);
  }

  // The execution's side (ExecutionControl).

  private pause(): void {
    const { host } = this;
    if (!host.inFlight(this)) return;
    this.isPaused = true;
    host.pauseReading();
    // The server only waits on TCP now: its time is what counts (D51).
    this.deadline?.pause();
    // Left unread when the connection is closing or going back to its
    // pool: nobody will read it now (D50), so cancel it rather than
    // wait. Not from inside the push that paused it.
    const reason = host.unreadReason();
    if (reason !== undefined && (host.abandonClaimed() || this.unread)) {
      queueMicrotask(() => void this.abort(reason));
    }
  }

  private resume(): void {
    this.isPaused = false;
    this.deadline?.resume();
    if (this.host.inFlight(this)) this.host.resumeReading();
  }

  private cancel(reason: AseError): Promise<void> | undefined {
    this.cancelledWith = reason;
    if (!this.started) return undefined;
    this.host.interrupt(this, reason);
    return this.over.promise;
  }
}
