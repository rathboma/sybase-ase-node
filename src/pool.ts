// The connection pool (M8.2, docs/research/ecosystem.md §4.3): connections
// opened as they are needed up to `max`, handed out in the order they were
// asked for, put back as they were found (a transaction left open rolled
// back, the database the pool's), and closed when idle too long, too old or
// broken. Concurrency for one application comes from here: a connection
// runs one request at a time (ARCHITECTURE "Rule 2").

import { EventEmitter } from 'node:events';
import {
  type ConnectOptions,
  checkInteger,
  checkSignal,
  checkTimeout,
  resolveConfig,
} from './config.ts';
import {
  Connection,
  ConnectionAccess,
  type ConnectionState,
  isolationOf,
  resultOptionsOf,
} from './connection.ts';
import { AseError, type ServerMessage } from './errors.ts';
import type {
  BatchOptions,
  BatchResult,
  Execution,
  ProcedureOptions,
  ProcedureResult,
  QueryResult,
  RequestOptions,
  ResultEvent,
  Row,
  TransactionOptions,
} from './result.ts';
import { abortError, onAbort } from './session/abort.ts';
import { ExecutionStream } from './session/execution.ts';
import type { ProcedureParams } from './session/procedure.ts';
import { openSession, type Session, type SessionConfig } from './session/session.ts';
import { resetSession } from './session/transaction.ts';
import type { Params } from './sql/placeholders.ts';
import { isStatement, type Statement } from './sql/statement.ts';

/**
 * What a pool does to a connection given back (`release()`) before it
 * hands it out again: `rollback` (the default) rolls back a transaction
 * left open and goes back to the pool's database after a `use`; `none`
 * leaves the session as it is; a function does `rollback`'s work and then
 * its own, with the connection (to drop temp tables, set options back).
 * Whatever the mode, the statements the holder prepared and didn't close
 * are deallocated first. If the reset fails, or the function throws, the
 * connection is closed and the pool emits `'connectionError'` (phase
 * `reset` or `onRelease`): listen for it, or a buggy function silently
 * turns every `acquire()` into a new login.
 */
export type ReleaseMode = 'rollback' | 'none' | ((connection: PooledConnection) => Promise<void>);

/** Validation of an idle connection before it is handed out. */
export type ValidateMode = 'never' | 'onAcquire';

export interface PoolOptions extends Omit<ConnectOptions, 'signal' | 'newPassword'> {
  /** The most connections open at once, those being opened included. Default 10. */
  readonly max?: number | undefined;
  /**
   * Connections kept open even when idle, opened when the pool is made
   * and again after one closes. Default 0. A failure to open one is
   * emitted as `'connectionError'` (phase `connect`).
   */
  readonly min?: number | undefined;
  /**
   * Time allowed for `acquire()` (and so for `pool.query()` to start):
   * waiting for a connection to come free, or for a new one to open. Runs
   * out with `EPOOL_TIMEOUT`. 0 for none. Default 30000.
   */
  readonly acquireTimeoutMs?: number | undefined;
  /** Time an idle connection beyond `min` stays open. 0 for ever. Default 30000. */
  readonly idleTimeoutMs?: number | undefined;
  /**
   * Age after which a connection is closed: when idle, or when given
   * back. 0 for none, the default.
   */
  readonly maxLifetimeMs?: number | undefined;
  /**
   * `onAcquire`: an idle connection is pinged (`ping()`, a round trip that
   * runs no SQL) before it is handed out, and closed if it doesn't answer
   * within 5 s; the next one is tried, or a new one opened. `never` (the
   * default): only a connection known to be closed is passed over. TCP
   * keepalive (`keepAlive`, on by default) is what finds a link that died
   * silently while idle; `onAcquire` finds it at the cost of a round trip
   * per acquire.
   */
  readonly validate?: ValidateMode | undefined;
  /** What to do to a connection given back. Default `rollback`. See {@link ReleaseMode}. */
  readonly onRelease?: ReleaseMode | undefined;
}

/** The pool's options, checked and with their defaults. */
interface PoolConfig {
  readonly session: SessionConfig;
  readonly max: number;
  readonly min: number;
  readonly acquireTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly maxLifetimeMs: number;
  readonly validate: ValidateMode;
  readonly onRelease: ReleaseMode;
}

/** A snapshot of the pool. */
export interface PoolStats {
  /** Connections open, being opened or being closed: what counts against `max`. */
  readonly total: number;
  /** Open and waiting to be handed out. */
  readonly idle: number;
  /** Handed out, or being validated or reset. */
  readonly busy: number;
  /** `acquire()` calls (and pool requests) waiting for a connection. */
  readonly pending: number;
}

export interface AcquireOptions {
  /** Stops waiting for a connection: `acquire()` rejects with `ECANCEL`, its reason as `cause`. */
  readonly signal?: AbortSignal | undefined;
}

export const DEFAULT_POOL_MAX = 10;
export const DEFAULT_ACQUIRE_TIMEOUT_MS = 30_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
/** How long `validate: 'onAcquire'` waits for an idle connection's ping. */
export const VALIDATE_TIMEOUT_MS = 5000;

const VALIDATE_MODES: readonly ValidateMode[] = ['never', 'onAcquire'];

/**
 * Makes a pool (ecosystem.md §4.3). Opens nothing yet unless `min` says
 * so: connections open as requests need them. Throws a `TypeError` or
 * `RangeError` for an option that can't be right, as `connect()` would.
 *
 * ```ts
 * const pool = createPool({ host, user, password, database, max: 5 });
 * const { rows } = await pool.query('select * from t where id = ?', [1]);
 * await pool.transaction(async (tx) => { await tx.query('...'); });
 * await pool.end();
 * ```
 */
export function createPool(options: PoolOptions): Pool {
  return new Pool(resolvePoolConfig(options), (config) => openSession(config));
}

function resolvePoolConfig(options: PoolOptions): PoolConfig {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('options must be an object');
  }
  if ((options as ConnectOptions).signal !== undefined) {
    throw new TypeError('signal is not a pool option: pass one to acquire() or to a request');
  }
  if ((options as ConnectOptions).newPassword !== undefined) {
    throw new TypeError(
      'newPassword is not a pool option: change an expired password with connect() first',
    );
  }
  const session = resolveConfig(options);
  const max = options.max ?? DEFAULT_POOL_MAX;
  checkInteger('max', max, 1, 65_535);
  const min = options.min ?? 0;
  checkInteger('min', min, 0, max);
  const acquireTimeoutMs = checkTimeout(
    'acquireTimeoutMs',
    options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS,
  );
  const idleTimeoutMs = checkTimeout(
    'idleTimeoutMs',
    options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
  );
  const maxLifetimeMs = checkTimeout('maxLifetimeMs', options.maxLifetimeMs ?? 0);
  const validate = options.validate ?? 'never';
  if (!VALIDATE_MODES.includes(validate)) {
    throw new RangeError(
      `validate must be one of ${VALIDATE_MODES.join(', ')}, not ${String(validate)}`,
    );
  }
  const onRelease = options.onRelease ?? 'rollback';
  if (onRelease !== 'rollback' && onRelease !== 'none' && typeof onRelease !== 'function') {
    throw new RangeError(
      `onRelease must be 'rollback', 'none' or a function, not ${String(onRelease)}`,
    );
  }
  return { session, max, min, acquireTimeoutMs, idleTimeoutMs, maxLifetimeMs, validate, onRelease };
}

/** A connection the pool has open. */
interface Member {
  readonly session: Session;
  /** When it was opened (`performance.now()`). */
  readonly opened: number;
  /** The database after its setup: what a release goes back to. */
  readonly database: string;
  /** `idle`: in the idle list. `busy`: handed out, or being validated or reset. `closed`: forgotten. */
  status: 'idle' | 'busy' | 'closed';
  /** Who holds it, while someone does. */
  holder: PooledConnection | undefined;
  /** Closes it when idle too long or too old. */
  timer: NodeJS.Timeout | undefined;
}

/** An `acquire()` waiting for a connection. */
interface Waiter {
  readonly resolve: (connection: PooledConnection) => void;
  readonly reject: (error: unknown) => void;
}

/** Where in the pool's own work a {@link PoolConnectionError} happened. */
export type PoolErrorPhase = 'connect' | 'validate' | 'reset' | 'onRelease' | 'idle';

/** What the pool's `'connectionError'` event carries. */
export interface PoolConnectionError {
  /** What went wrong: the server's error, the socket's, what `onRelease` threw... */
  readonly error: unknown;
  /**
   * `connect`: opening a connection no caller was waiting for (`min`),
   * or rolling back a transaction a new one's setup left open;
   * `validate`: the ping of `validate: 'onAcquire'`; `reset`: putting a
   * released connection back (the rollback, `use`, deallocating
   * statements); `onRelease`: the `onRelease` function threw;
   * `idle`: an idle connection closed.
   */
  readonly phase: PoolErrorPhase;
}

export interface PoolEvents {
  /**
   * The pool's own work on a connection failed, where no caller would hear
   * of it: the connection was closed (or never opened), and is replaced
   * as needed. Not `'error'`, which would crash a process with no listener.
   */
  connectionError: [event: PoolConnectionError];
}

/**
 * A pool of connections to one server (ecosystem.md §4.3). Requests made
 * through it (`query()`, `execute()`, `callProcedure()`) each take a
 * connection for as long as they run; `acquire()` and `withConnection()`
 * keep one for a run of requests (a GUI's editor tab, a stream), and
 * `transaction()` for a transaction. Every connection comes back as the
 * pool found it, as far as TDS allows ({@link ReleaseMode}): TDS 5.0 has
 * no way to reset a session, so temp tables, `set` options a request
 * changed and variables... stay with the connection.
 *
 * Connections open as they are needed, up to `max`; those asked for while
 * none is free wait in order, up to `acquireTimeoutMs`. A connection
 * that closes (the server dropped it, a protocol error, a cancel that
 * went unacknowledged) is forgotten and replaced as needed; a request
 * that fails because of it isn't retried.
 */
export class Pool extends EventEmitter<PoolEvents> implements AsyncDisposable {
  private readonly config: PoolConfig;
  private readonly open: (config: SessionConfig) => Promise<Session>;
  private readonly members = new Set<Member>();
  /** The idle members, the most recently given back last: handed out first. */
  private readonly idle: Member[] = [];
  /** The `acquire()`s waiting, first come first served. */
  private readonly waiters: Waiter[] = [];
  /** Connections being opened. */
  private opening = 0;
  /** Idle members being pinged before being handed out. */
  private validating = 0;
  /** New connections being rolled back before their first hand-out (`session.init` began a transaction). */
  private preparing = 0;
  /** Graceful closes under way, which `end()` waits for. */
  private readonly closing = new Set<Promise<void>>();
  /** Aborts the connects under way once the pool is ended. */
  private readonly aborter = new AbortController();
  /** The connections `execute()` holds for its executions: the pool's own, which `end()` may cancel. */
  private readonly executing = new WeakSet<PooledConnection>();
  private ended = false;
  private ending: Promise<void> | undefined;
  private readonly emptied = Promise.withResolvers<void>();

  /** Use {@link createPool}. */
  constructor(config: PoolConfig, open: (config: SessionConfig) => Promise<Session>) {
    super();
    this.config = config;
    this.open = open;
    this.fillToMin();
  }

  /** How many connections are open, idle and busy, and how many requests wait. */
  get stats(): PoolStats {
    const total = this.members.size + this.opening + this.closing.size;
    const idle = this.idle.length;
    return { total, idle, busy: this.members.size - idle, pending: this.waiters.length };
  }

  /**
   * A connection of the caller's own until `release()` (or `await
   * using`): a free one, or a new one if fewer than `max` are open, or
   * the first given back. Validated first with `validate: 'onAcquire'`.
   *
   * Rejects with `EPOOL_TIMEOUT` after `acquireTimeoutMs`, `ECANCEL` when
   * `options.signal` aborts, `ECLOSED` once the pool is ended, or with what
   * failed to open a connection it needed (`ECONNECT`, `ELOGIN`...): the
   * longest waiting caller hears of it.
   */
  acquire(options?: AcquireOptions): Promise<PooledConnection> {
    let signal: AbortSignal | undefined;
    try {
      if (options !== undefined && (typeof options !== 'object' || options === null)) {
        throw new TypeError('options must be an object');
      }
      signal = options?.signal === undefined ? undefined : checkSignal(options.signal);
    } catch (error) {
      return Promise.reject(error);
    }
    if (this.ended) return Promise.reject(endedError());
    if (signal?.aborted) return Promise.reject(abortError(signal));
    return new Promise<PooledConnection>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let unwatch = noop;
      const settle = (): boolean => {
        const at = this.waiters.indexOf(waiter);
        if (at === -1) return false;
        this.waiters.splice(at, 1);
        clearTimeout(timer);
        unwatch();
        return true;
      };
      const waiter: Waiter = {
        resolve: (connection) => {
          settle();
          resolve(connection);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
      };
      const { acquireTimeoutMs } = this.config;
      if (acquireTimeoutMs > 0) {
        timer = setTimeout(() => {
          if (settle()) reject(this.timeoutError());
        }, acquireTimeoutMs);
      }
      this.waiters.push(waiter);
      if (signal !== undefined) {
        const watched = signal;
        unwatch = onAbort(watched, () => {
          if (settle()) reject(abortError(watched));
        });
      }
      this.dispense();
    });
  }

  /**
   * Runs `fn` with a connection of its own ({@link acquire}), and gives
   * it back once the promise `fn` returns settles, whichever way.
   * Resolves or rejects as `fn` does, once the connection is back.
   */
  async withConnection<T>(
    fn: (connection: PooledConnection) => Promise<T>,
    options?: AcquireOptions,
  ): Promise<T> {
    if (typeof fn !== 'function') throw new TypeError('fn must be a function');
    const connection = await this.acquire(options);
    try {
      return await fn(connection);
    } finally {
      await connection.release();
    }
  }

  /**
   * Runs `fn` in a transaction on a connection of its own
   * (`connection.transaction(fn, options)`), then gives the connection
   * back. `options.signal` stops waiting for a connection.
   */
  transaction<T>(
    fn: (tx: Connection) => Promise<T>,
    options?: TransactionOptions & AcquireOptions,
  ): Promise<T> {
    try {
      if (typeof fn !== 'function') throw new TypeError('fn must be a function');
      isolationOf(options);
    } catch (error) {
      return Promise.reject(error);
    }
    const acquire = options?.signal === undefined ? undefined : { signal: options.signal };
    const transaction =
      options?.isolationLevel === undefined
        ? undefined
        : { isolationLevel: options.isolationLevel };
    return this.withConnection((connection) => connection.transaction(fn, transaction), acquire);
  }

  /**
   * `connection.query()` on a connection taken for it, given back once
   * the result is in. `options.signal` also stops the wait for a
   * connection; `options.timeoutMs` counts from the send, as on a
   * connection, and `acquireTimeoutMs` bounds the wait.
   */
  query<R = unknown[]>(
    sql: string,
    params: Params | undefined,
    options: RequestOptions & { readonly rowMode: 'array' },
  ): Promise<QueryResult<R>>;
  query<R = Row>(sql: string, params?: Params, options?: RequestOptions): Promise<QueryResult<R>>;
  query<R = unknown[]>(
    sql: Statement,
    params: undefined,
    options: RequestOptions & { readonly rowMode: 'array' },
  ): Promise<QueryResult<R>>;
  query<R = Row>(
    sql: Statement,
    params?: undefined,
    options?: RequestOptions,
  ): Promise<QueryResult<R>>;
  query<R>(
    sql: string | Statement,
    params?: Params,
    options?: RequestOptions,
  ): Promise<QueryResult<R>> {
    try {
      this.checkRequest(sql, options);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.withConnection(
      (connection) => connection.query<R>(sql as string, params, options),
      acquireOptions(options),
    );
  }

  /**
   * `connection.callProcedure()` on a connection taken for it, given back
   * once the result is in; the options as for {@link query}.
   */
  callProcedure<R = unknown[]>(
    procedure: string,
    params: ProcedureParams | undefined,
    options: ProcedureOptions & { readonly rowMode: 'array' },
  ): Promise<ProcedureResult<R>>;
  callProcedure<R = Row>(
    procedure: string,
    params?: ProcedureParams,
    options?: ProcedureOptions,
  ): Promise<ProcedureResult<R>>;
  callProcedure<R>(
    procedure: string,
    params?: ProcedureParams,
    options?: ProcedureOptions,
  ): Promise<ProcedureResult<R>> {
    try {
      if (typeof procedure !== 'string' || procedure === '') {
        throw new TypeError('procedure must be the name of a procedure, a non-empty string');
      }
      resultOptionsOf(options, this.config.session.types);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.withConnection(
      (connection) => connection.callProcedure<R>(procedure, params, options),
      acquireOptions(options),
    );
  }

  /**
   * `connection.executeMany()` on a connection taken for it, given back
   * once the result is in; the options as for {@link query}.
   */
  executeMany(sql: string, rows: readonly Params[], options?: BatchOptions): Promise<BatchResult> {
    try {
      if (typeof sql !== 'string') throw new TypeError('sql must be a string');
      if (!Array.isArray(rows)) {
        throw new TypeError('rows must be an array of rows of values: arrays, or objects');
      }
      resultOptionsOf(options, this.config.session.types);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.withConnection(
      (connection) => connection.executeMany(sql, rows, options),
      acquireOptions(options),
    );
  }

  /**
   * `connection.execute()` on a connection taken for it, which is given
   * back once the connection is done with the request: its whole response
   * read (into the execution, if the reader is behind), or the request
   * failed or cancelled. The request is queued at the call; reading it
   * starts once a connection is free, and fails with what failed to get
   * one (`EPOOL_TIMEOUT`...). As on a connection, read it or cancel it: a
   * result too big to wait in the execution (past `highWaterMark`) keeps
   * its connection until it is read.
   */
  execute<R = unknown[]>(
    sql: string,
    params: Params | undefined,
    options: RequestOptions & { readonly rowMode: 'array' },
  ): Execution<R>;
  execute<R = Row>(sql: string, params?: Params, options?: RequestOptions): Execution<R>;
  execute<R = unknown[]>(
    sql: Statement,
    params: undefined,
    options: RequestOptions & { readonly rowMode: 'array' },
  ): Execution<R>;
  execute<R = Row>(sql: Statement, params?: undefined, options?: RequestOptions): Execution<R>;
  execute<R>(sql: string | Statement, params?: Params, options?: RequestOptions): Execution<R> {
    try {
      this.checkRequest(sql, options);
    } catch (error) {
      return ExecutionStream.failed<R>(error);
    }
    return new PooledExecution<R>(
      (signal) => this.acquire({ signal }),
      (connection) => {
        this.executing.add(connection);
        // end() may have come between the hand-over and now.
        if (this.ended) this.abandon(connection);
        return connection.execute<R>(sql as string, params, options);
      },
      options?.signal,
    );
  }

  /**
   * Ends the pool: `acquire()` and the pool's requests reject with
   * `ECLOSED` from now on, those waiting for a connection too (also one
   * being opened for them: they hadn't started); idle
   * connections are closed now, and those handed out once they are given
   * back, so this resolves when every connection is closed, after the
   * work in flight. Never rejects. A `pool.execute()` left unread (never
   * iterated, no `rows()` or `collect()`) doesn't hold it: once it fills
   * it is cancelled, and reading it fails with `ECLOSED`. One being read
   * is waited for.
   */
  end(): Promise<void> {
    if (this.ending !== undefined) return this.ending;
    this.ended = true;
    for (const waiter of [...this.waiters]) waiter.reject(endedError());
    this.aborter.abort(endedError());
    // The pool's own executions, left unread, would hold their connection
    // for good: cancel them if their reader falls behind (D50).
    for (const member of this.members) {
      if (member.holder !== undefined && this.executing.has(member.holder)) {
        this.abandon(member.holder);
      }
    }
    for (const member of this.idle.splice(0)) this.retire(member);
    this.checkEmpty();
    this.ending = this.emptied.promise;
    return this.ending;
  }

  /** Marks the session behind `holder`, one of the pool's own executions', as ended (D50). */
  private abandon(holder: PooledConnection): void {
    for (const member of this.members) {
      if (member.holder === holder) {
        member.session.abandonUnread(
          new AseError('ECLOSED', 'the pool was ended before this execution was read'),
        );
      }
    }
  }

  /** `end()`, for `await using`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.end();
  }

  /**
   * Hands out what can be: idle members to the waiters (after a ping,
   * with `validate: 'onAcquire'`), then new connections for the waiters
   * nothing else is coming for, while fewer than `max` are open.
   */
  private dispense(): void {
    if (this.ended) return;
    while (this.waiters.length > this.validating && this.idle.length > 0) {
      const member = this.idle.pop() as Member;
      clearTimeout(member.timer);
      member.timer = undefined;
      member.status = 'busy';
      if (this.config.validate === 'onAcquire') void this.validate(member);
      else this.handOver(member);
    }
    while (
      this.waiters.length > this.validating + this.opening + this.preparing &&
      this.members.size + this.opening + this.closing.size < this.config.max
    ) {
      this.create();
    }
  }

  /** Gives `member` to the longest waiting caller. */
  private handOver(member: Member): void {
    const waiter = this.waiters[0];
    if (waiter === undefined) {
      this.offer(member);
      return;
    }
    const holder: PooledConnection = new PooledConnection(member.session, (freeze) =>
      this.release(member, holder, freeze),
    );
    member.holder = holder;
    member.status = 'busy';
    waiter.resolve(holder);
  }

  /** Pings an idle member before handing it out: one that doesn't answer is closed. */
  private async validate(member: Member): Promise<void> {
    this.validating += 1;
    let timer: NodeJS.Timeout | undefined;
    let alive = false;
    try {
      const timedOut = new Promise<void>((_, reject) => {
        timer = setTimeout(
          () => reject(new AseError('ETIMEOUT', `the ping took over ${VALIDATE_TIMEOUT_MS} ms`)),
          VALIDATE_TIMEOUT_MS,
        );
      });
      await Promise.race([member.session.ping({ timeoutMs: 0 }), timedOut]);
      alive = true;
    } catch (error) {
      member.session.destroy(
        new AseError('ECLOSED', 'the pool closed a connection that failed validation', {
          cause: error,
        }),
      );
      this.report(error, 'validate');
    } finally {
      clearTimeout(timer);
      this.validating -= 1;
    }
    if (alive) this.offer(member);
    this.dispense();
  }

  /** Opens a connection; it goes to the longest waiting caller, or idle. */
  private create(): void {
    this.opening += 1;
    const failed = (error: unknown): void => {
      this.opening -= 1;
      // The longest waiting caller nothing else is coming for hears why.
      const waiter =
        !this.ended && this.waiters.length > this.validating + this.opening + this.preparing
          ? this.waiters[0]
          : undefined;
      waiter?.reject(error);
      this.dispense();
      this.checkEmpty();
      // Nobody heard: a connect for `min`, or one whose caller went away.
      if (waiter === undefined && !this.ended) this.report(error, 'connect');
    };
    this.open({ ...this.config.session, signal: this.aborter.signal }).then((session) => {
      if (session.state === 'closed') {
        // Closed before the pool could hear of it.
        failed(new AseError('ECLOSED', 'the connection closed as soon as it opened'));
        return;
      }
      this.opening -= 1;
      const member = this.adopt(session);
      // `session.init` may have begun one (a table read in chained mode): handed out with none.
      if (session.inTransaction) {
        this.preparing += 1;
        void this.reset(member, true).finally(() => {
          this.preparing -= 1;
          this.dispense();
        });
      } else {
        this.offer(member);
      }
      this.dispense();
      this.checkEmpty();
    }, failed);
  }

  /** Takes a new session in. */
  private adopt(session: Session): Member {
    const member: Member = {
      session,
      opened: performance.now(),
      database: session.database,
      status: 'busy',
      holder: undefined,
      timer: undefined,
    };
    this.members.add(member);
    session.onClose = (error) => this.closed(member, error);
    session.onMessage = (message) => member.holder?.emit('message', message);
    return member;
  }

  /**
   * A free member: to the longest waiting caller, or idle; closed instead
   * once the pool is ended or the member too old.
   */
  private offer(member: Member): void {
    if (member.status === 'closed') return;
    if (this.ended || this.expired(member)) {
      this.retire(member);
      this.fillToMin();
      return;
    }
    if (this.waiters.length > 0) {
      this.handOver(member);
      return;
    }
    member.status = 'idle';
    this.idle.push(member);
    this.scheduleIdle(member);
  }

  /** What `release()` does: puts the session back as the pool found it, then offers it. */
  private async release(
    member: Member,
    holder: PooledConnection,
    freeze: () => void,
  ): Promise<void> {
    if (member.holder === holder) member.holder = undefined;
    // The holder's requests are its own: they finish first, and its handle shows their outcome.
    await member.session.drain();
    freeze();
    return this.reset(member);
  }

  /**
   * Puts a member's session back as the pool hands it out ({@link
   * ReleaseMode}), then offers it. A `fresh` one, which `session.init`
   * left in a transaction, is only rolled back, whatever `onRelease`.
   */
  private async reset(member: Member, fresh = false): Promise<void> {
    if (member.status === 'closed') return;
    const { session } = member;
    if (isClosed(session)) {
      this.closed(member, undefined);
      return;
    }
    const onRelease = fresh ? 'rollback' : this.config.onRelease;
    let phase: PoolErrorPhase = fresh ? 'connect' : 'reset';
    try {
      // Whatever onRelease: the holder's statements are no one else's, and
      // would pile up on the server for the session's life (03 §4.3).
      await session.deallocateAll();
      if (onRelease !== 'none') {
        await resetSession(session, member.database);
        if (typeof onRelease === 'function') {
          const resetter: PooledConnection = new PooledConnection(session, (freeze) => {
            freeze();
            return Promise.resolve();
          });
          try {
            await onRelease(resetter);
          } catch (error) {
            phase = 'onRelease';
            throw error;
          } finally {
            void resetter.release();
          }
          await session.drain();
          // Its own statements too: the next holder inherits none.
          await session.deallocateAll();
        }
        if (!isClosed(session) && session.inTransaction) {
          throw new AseError('ETRANSACTION', 'a transaction was still open after the reset');
        }
      }
    } catch (error) {
      session.destroy(
        new AseError('ECLOSED', 'the pool closed a connection it could not reset', {
          cause: error,
        }),
      );
      this.report(error, phase);
      return;
    }
    if (isClosed(session)) {
      this.closed(member, undefined);
      return;
    }
    this.offer(member);
  }

  /** A member's session closed: forget it, and open another if one is needed. */
  private closed(member: Member, error: AseError | undefined): void {
    const idle = member.status === 'idle';
    this.forget(member);
    this.fillToMin();
    this.dispense();
    this.checkEmpty();
    // Last: a listener that throws mustn't stop the bookkeeping above.
    if (idle && error !== undefined) this.report(error, 'idle');
    member.holder?.emit('close', error);
  }

  /**
   * Emits `'connectionError'` (#100). A listener that throws is the
   * application's bug: it surfaces as an uncaught exception, as a throwing
   * listener would, without breaking the pool's work that called this.
   */
  private report(error: unknown, phase: PoolErrorPhase): void {
    try {
      this.emit('connectionError', { error, phase });
    } catch (thrown) {
      process.nextTick(() => {
        throw thrown;
      });
    }
  }

  /**
   * Closes a member gracefully (LOGOUT), forgetting it now; it counts
   * against `max` until it has closed, so the server never sees more.
   */
  private retire(member: Member): void {
    this.forget(member);
    const closing = member.session.close();
    this.closing.add(closing);
    void closing.then(() => {
      this.closing.delete(closing);
      this.fillToMin();
      this.dispense();
      this.checkEmpty();
    });
  }

  private forget(member: Member): void {
    if (member.status === 'closed') return;
    if (member.status === 'idle') {
      const at = this.idle.indexOf(member);
      if (at !== -1) this.idle.splice(at, 1);
    }
    member.status = 'closed';
    clearTimeout(member.timer);
    member.timer = undefined;
    this.members.delete(member);
  }

  /** Opens connections until `min` are open or opening. */
  private fillToMin(): void {
    const { min, max } = this.config;
    while (
      !this.ended &&
      this.members.size + this.opening < min &&
      this.members.size + this.opening + this.closing.size < max
    ) {
      this.create();
    }
  }

  private expired(member: Member): boolean {
    const { maxLifetimeMs } = this.config;
    return maxLifetimeMs > 0 && performance.now() - member.opened >= maxLifetimeMs;
  }

  /** Closes an idle member once it has been idle `idleTimeoutMs` (beyond `min`) or lived `maxLifetimeMs`. */
  private scheduleIdle(member: Member, idleFor = this.config.idleTimeoutMs): void {
    const { maxLifetimeMs } = this.config;
    const idle = idleFor > 0 ? idleFor : Number.POSITIVE_INFINITY;
    const life =
      maxLifetimeMs > 0
        ? Math.max(0, member.opened + maxLifetimeMs - performance.now())
        : Number.POSITIVE_INFINITY;
    const delay = Math.min(idle, life);
    if (delay === Number.POSITIVE_INFINITY) return;
    const idleTimedOut = idle <= life;
    member.timer = setTimeout(() => {
      member.timer = undefined;
      if (member.status !== 'idle') return;
      if (this.expired(member)) {
        this.retire(member);
        this.fillToMin();
      } else if (idleTimedOut && this.members.size + this.opening > this.config.min) {
        this.retire(member);
      } else {
        // Kept for `min`: only its lifetime can close it now.
        this.scheduleIdle(member, 0);
      }
    }, delay);
    member.timer.unref();
  }

  private checkEmpty(): void {
    if (this.ended && this.members.size === 0 && this.opening === 0 && this.closing.size === 0) {
      this.emptied.resolve();
    }
  }

  /** Throws what a request with these arguments would fail with before it is sent, so no connection is taken for it. */
  private checkRequest(sql: unknown, options: RequestOptions | undefined): void {
    if (typeof sql !== 'string' && !isStatement(sql)) throw new TypeError(SQL_TYPE_ERROR);
    resultOptionsOf(options, this.config.session.types);
  }

  private timeoutError(): AseError {
    const { acquireTimeoutMs, max } = this.config;
    const { busy, pending } = this.stats;
    return new AseError(
      'EPOOL_TIMEOUT',
      `no connection came free within ${acquireTimeoutMs} ms (${busy} of at most ${max} in use, ${pending} more waiting)`,
    );
  }
}

/**
 * A connection handed out by a pool: a {@link Connection} until
 * `release()`, after which it can't be used (its requests reject with
 * `ECLOSED`, its `state` is `closed`) as the pool may have handed the
 * session to someone else. `close()` and `destroy()` close the
 * connection for good (the pool opens another when it needs one);
 * `await using` releases it.
 */
export class PooledConnection extends Connection {
  private readonly giveBack: (freeze: () => void) => Promise<void>;
  private released: Promise<void> | undefined;
  /** What the session said as it was given back: the next holder's isn't this one's to see. */
  private left: { readonly inTransaction: boolean; readonly database: string } | undefined;

  /** Pools make these. */
  /** `giveBack` calls `freeze` once the holder's requests are over: from then on the handle shows the session as it was. */
  constructor(session: Session, giveBack: (freeze: () => void) => Promise<void>) {
    super(session, false);
    this.giveBack = giveBack;
  }

  override get state(): ConnectionState {
    return this.released === undefined ? super.state : 'closed';
  }

  /** As {@link Connection.inTransaction}; once released, as it was then. */
  override get inTransaction(): boolean {
    return this.left?.inTransaction ?? super.inTransaction;
  }

  /** As {@link Connection.database}; once released, as it was then. */
  override get database(): string {
    return this.left?.database ?? super.database;
  }

  /**
   * Gives the connection back to the pool, which resets it ({@link
   * ReleaseMode}) once the requests made on it have finished, and hands
   * it out again. Make no request on it after; one still running holds
   * it until it ends, and an execution left unread for good. Resolves
   * once the connection is back in the pool, or closed if it couldn't be
   * reset; never rejects. Calling it again does nothing more.
   */
  release(): Promise<void> {
    if (this.released === undefined) {
      this.released = this.giveBack(() => {
        this.left ??= { inTransaction: super.inTransaction, database: super.database };
      });
    }
    return this.released;
  }

  /** `release()`, for `await using`. */
  override [Symbol.asyncDispose](): Promise<void> {
    return this.release();
  }

  protected override createAccess(): ConnectionAccess {
    return new PooledAccess(this, this.session, () => this.released !== undefined);
  }
}

/**
 * The execution `pool.execute()` returns: it waits for a connection, then
 * is the connection's execution, and gives the connection back once the
 * connection is done with it.
 */
class PooledExecution<R> implements Execution<R> {
  private readonly started: Promise<Execution<R>>;
  private readonly acquireAborter = new AbortController();
  private inner: Execution<R> | undefined;
  private connection: PooledConnection | undefined;
  private consumer: string | undefined;
  /** Cancelled before a connection came: what the reading ends with. */
  private cancelled: AseError | undefined;
  private stopping: Promise<void> | undefined;

  constructor(
    acquire: (signal: AbortSignal) => Promise<PooledConnection>,
    run: (connection: PooledConnection) => Execution<R>,
    signal: AbortSignal | undefined,
  ) {
    let acquireSignal = this.acquireAborter.signal;
    try {
      if (signal !== undefined)
        acquireSignal = AbortSignal.any([checkSignal(signal), acquireSignal]);
    } catch {
      // A signal that is none: the execution itself fails with it, below.
    }
    this.started = acquire(acquireSignal).then((connection) => {
      if (this.cancelled !== undefined) {
        void connection.release();
        throw this.cancelled;
      }
      this.connection = connection;
      const inner = run(connection);
      this.inner = inner;
      // Back as soon as the connection is done with the request, read or
      // not: what the reader hasn't taken yet waits in the execution.
      if (inner instanceof ExecutionStream) void inner.settled.then(() => this.giveBack());
      return inner;
    });
    this.started.catch(noop);
  }

  get messages(): readonly ServerMessage[] {
    return this.inner?.messages ?? [];
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<ResultEvent<R>> {
    this.claim('as an async iterable');
    return this.iterate((inner) => inner[Symbol.asyncIterator]());
  }

  rows(): AsyncIterableIterator<R> {
    this.claim('with rows()');
    return this.iterate((inner) => inner.rows());
  }

  collect(): Promise<QueryResult<R>> {
    try {
      this.claim('with collect()');
    } catch (error) {
      return Promise.reject(error);
    }
    return this.execution().then(async (inner) => {
      try {
        return await inner.collect();
      } finally {
        await this.giveBack();
      }
    });
  }

  cancel(): Promise<void> {
    this.stopping ??= this.stop();
    return this.stopping;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.cancel();
  }

  private async stop(): Promise<void> {
    if (this.inner === undefined) {
      this.cancelled = new AseError('ECANCEL', 'the request was cancelled');
      this.acquireAborter.abort(this.cancelled);
      await this.started.catch(noop);
    }
    if (this.inner !== undefined) await this.inner.cancel();
    await this.giveBack();
  }

  /** The connection's execution, once there is one; rejects with why there is none. */
  private async execution(): Promise<Execution<R>> {
    try {
      return await this.started;
    } catch (error) {
      throw this.cancelled ?? error;
    }
  }

  private async giveBack(): Promise<void> {
    await this.connection?.release();
  }

  private claim(how: string): void {
    if (this.consumer !== undefined) {
      throw new TypeError(
        `this Execution is already being read ${this.consumer}: it can be read only once`,
      );
    }
    this.consumer = how;
  }

  private iterate<T>(
    open: (inner: Execution<R>) => AsyncIterableIterator<T>,
  ): AsyncIterableIterator<T> {
    let iterator: AsyncIterableIterator<T> | undefined;
    let finished = false;
    const finish = async (): Promise<void> => {
      finished = true;
      await this.giveBack();
    };
    const result: AsyncIterableIterator<T> = {
      next: async (): Promise<IteratorResult<T>> => {
        if (finished) return { done: true, value: undefined };
        let step: IteratorResult<T>;
        try {
          iterator ??= open(await this.execution());
          step = await iterator.next();
        } catch (error) {
          await finish();
          throw error;
        }
        if (step.done === true) await finish();
        return step;
      },
      return: async (): Promise<IteratorResult<T>> => {
        if (!finished) {
          finished = true;
          void iterator?.return?.();
          await this.cancel();
        }
        return { done: true, value: undefined };
      },
      [Symbol.asyncIterator]() {
        return result;
      },
    };
    return result;
  }
}

/** The part of a request's options that bears on getting a connection. */
function acquireOptions(options: RequestOptions | undefined): AcquireOptions | undefined {
  const signal = options?.signal;
  return signal === undefined ? undefined : { signal };
}

/** Read anew each time: a session can close across an await. */
function isClosed(session: Session): boolean {
  return session.state === 'closed';
}

const SQL_TYPE_ERROR = 'sql must be a string, or a Statement from the sql tag';

function endedError(): AseError {
  return new AseError('ECLOSED', 'the pool has been ended');
}

function noop(): void {}

/** A pooled handle's access: refused (`ECLOSED`) once it has been released. */
class PooledAccess extends ConnectionAccess {
  private readonly released: () => boolean;

  constructor(connection: Connection, session: Session, released: () => boolean) {
    super(connection, session);
    this.released = released;
  }

  override live(): Session {
    if (this.released()) {
      throw new AseError('ECLOSED', 'the connection has been released to the pool');
    }
    return super.live();
  }
}
