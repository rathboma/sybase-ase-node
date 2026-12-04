// Prepared statements (docs/protocol/03 §4, D48): what `conn.prepare()`
// resolves with. A thin face over the session's DYNAMIC requests, made
// through the connection that prepared it, so a released pooled handle
// or an ended transaction stops it as it stops that connection.

import { AseError } from './errors.ts';
import type { PingOptions, QueryResult, RequestOptions, Row } from './result.ts';
import { ExecutionStream } from './session/execution.ts';
import type { Prepared, ResultOptions, Session } from './session/session.ts';
import type { Params } from './sql/placeholders.ts';
import { bindPrepared, type PreparedText } from './sql/prepared.ts';
import type { ColumnMetadata } from './types/column-metadata.ts';
import { type AseTypeName, typeName } from './types/column-metadata.ts';
import { snapshotParam } from './types/param-encoder.ts';

/** A parameter of a prepared statement, as the server inferred it from where its `?` is. */
export interface ParameterMetadata {
  /** 0-based, in the order of the statement's placeholders. */
  readonly index: number;
  /** For a `:name` placeholder, its name. */
  readonly name?: string;
  readonly type: AseTypeName;
  /** The TDS datatype the server described it as (02 §2.2). */
  readonly wireType: number;
  /** The maximum length in bytes, for types that aren't fixed-length. */
  readonly length?: number;
  readonly precision?: number;
  readonly scale?: number;
}

/** What a prepared statement needs from the connection that prepared it. */
export interface PreparedHost {
  /** The session, for an execution: throws what a request on the connection would (`ECLOSED` once released, `ETRANSACTION`). */
  readonly forRequest: () => Session;
  /**
   * The session, to deallocate on: throws `ECLOSED` once a pooled handle
   * has been released (the pool deallocates then). Not refused once a
   * transaction it was prepared in is over: the statement outlives it.
   */
  readonly owner: () => Session;
  /** What `options` says about the results, checked, with the connection's defaults. */
  readonly resultOptions: (options: RequestOptions | undefined) => ResultOptions;
  /** `options.signal` and `options.timeoutMs`, checked, and the connection's turn check. */
  readonly waitOptions: (options: PingOptions | undefined) => ResultOptions;
  /** Runs a request through the query tracing channel when it has subscribers. */
  readonly traced: <T extends QueryResult<unknown>>(
    sql: string,
    run: () => Promise<T>,
  ) => Promise<T>;
}

/**
 * A statement prepared on the server, from `conn.prepare(sql)`, to run
 * many times with different values: ASE compiles it once, as a temporary
 * procedure, and each execution sends only its id and the values (03 §4).
 *
 * ```ts
 * await using insert = await conn.prepare('insert into t (id, name) values (?, ?)');
 * for (const [id, name] of rows) await insert.query([id, name]);
 * ```
 *
 * Executions go through the connection that prepared it, queued with its
 * other requests; they stop when it does (a released pooled connection, a
 * `transaction()`'s connection once the transaction is over). `close()`
 * deallocates it on the server; closing the connection does, and so does
 * a pool when the connection goes back to it.
 */
export class PreparedStatement implements AsyncDisposable {
  /** The SQL as given to `prepare()`. */
  readonly sql: string;
  /** Its parameters, one per placeholder, typed as the server inferred them. */
  readonly parameters: readonly ParameterMetadata[];
  /**
   * The columns of the first result set it returns, as the server
   * described them at the prepare; empty for a statement that returns
   * none.
   */
  readonly columns: readonly ColumnMetadata[];
  private readonly host: PreparedHost;
  private readonly text: PreparedText;
  private readonly id: string;
  /** The session it was prepared on: its id means nothing on another. */
  private readonly session: Session;
  private closing: Promise<void> | undefined;
  /** `close()` has been called: executions are refused, even while a failed deallocation awaits a retry. */
  private closeRequested = false;

  /** Use `conn.prepare()`. */
  constructor(
    host: PreparedHost,
    session: Session,
    sql: string,
    text: PreparedText,
    prepared: Prepared,
  ) {
    this.host = host;
    this.session = session;
    this.sql = sql;
    this.text = text;
    this.id = prepared.id;
    this.columns = prepared.columns;
    this.parameters = prepared.params.map((format, index) => {
      const name = text.names?.[index];
      const { dataType, length, precision, scale } = format;
      return {
        index,
        ...(name !== undefined && { name }),
        type: typeName({ ...format, label: '', status: 0 }),
        wireType: dataType,
        ...(length !== undefined && { length }),
        ...(precision !== undefined && { precision }),
        ...(scale !== undefined && { scale }),
      };
    });
  }

  /**
   * `close()` has been called, the connection it was prepared on has
   * closed, or the statement is otherwise gone from the server (a pool
   * deallocated it on release).
   */
  get closed(): boolean {
    return this.closeRequested || !this.session.hasPrepared(this.id);
  }

  /**
   * Runs the statement with `params` once the requests before it on the
   * connection have finished, and resolves with its result sets, row
   * counts and messages, as `conn.query()` does.
   *
   * `params` are the values of its placeholders: an array for `?`s, in
   * order, or an object for `:name`s, by name; leave it out for a
   * statement without any. Values are inferred or typed as for
   * `conn.query()` (`{ type: sql.Decimal(10, 2), value }`), and the
   * server converts each to the type it inferred for its placeholder
   * ({@link parameters}), but not a string to a number (error 257).
   * `options` are as for `conn.query()`.
   *
   * Rejects as `conn.query()` does, with `EPARAM` when the values don't
   * match the placeholders, and with `ECLOSED` once the statement has
   * been closed.
   */
  query<R = unknown[]>(
    params: Params | undefined,
    options: RequestOptions & { readonly rowMode: 'array' },
  ): Promise<QueryResult<R>>;
  query<R = Row>(params?: Params, options?: RequestOptions): Promise<QueryResult<R>>;
  query<R>(params?: Params, options?: RequestOptions): Promise<QueryResult<R>> {
    let execution: ExecutionStream<R>;
    try {
      execution = this.start<R>(params, options);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.host.traced(this.sql, () => execution.collect());
  }

  /**
   * Runs the statement as {@link query} does, and streams its results as
   * `conn.execute()` does. Errors are thrown by the iteration, never by
   * the call.
   */
  execute<R = unknown[]>(
    params: Params | undefined,
    options: RequestOptions & { readonly rowMode: 'array' },
  ): ExecutionStream<R>;
  execute<R = Row>(params?: Params, options?: RequestOptions): ExecutionStream<R>;
  execute<R>(params?: Params, options?: RequestOptions): ExecutionStream<R> {
    try {
      return this.start<R>(params, options);
    } catch (error) {
      return ExecutionStream.failed<R>(error);
    }
  }

  private start<R>(
    params: Params | undefined,
    options: RequestOptions | undefined,
  ): ExecutionStream<R> {
    if (this.closeRequested) {
      throw new AseError('ECLOSED', 'the prepared statement has been closed');
    }
    const session = this.host.forRequest();
    if (session !== this.session) {
      throw new AseError('ECLOSED', 'the prepared statement belongs to another session');
    }
    const resultOptions = this.host.resultOptions(options);
    const values = bindPrepared(this.text, params);
    return session.executePrepared<R>({
      id: this.id,
      params: values.map(({ label, value }) => ({ name: '', label, value: snapshotParam(value) })),
      ...resultOptions,
    });
  }

  /**
   * Deallocates the statement on the server once the requests before it
   * on the connection have finished; executions made after reject with
   * `ECLOSED`. Calling it again returns the same promise. Resolves at once
   * when the connection has closed, or has been released to its pool
   * (which deallocates it), or is closing. Rejects as `conn.ping()` does
   * (`options` bound it), the statement closed all the same; calling it
   * again then tries the deallocation again.
   */
  close(options?: PingOptions): Promise<void> {
    this.closeRequested = true;
    if (this.closing === undefined) {
      const closing = this.deallocate(options);
      this.closing = closing;
      closing.catch(() => {
        if (this.closing === closing) this.closing = undefined;
      });
    }
    return this.closing;
  }

  private deallocate(options: PingOptions | undefined): Promise<void> {
    let session: Session;
    try {
      session = this.host.owner();
    } catch {
      return Promise.resolve();
    }
    if (
      session !== this.session ||
      session.state === 'closed' ||
      session.state === 'closing' ||
      !session.hasPrepared(this.id)
    ) {
      return Promise.resolve();
    }
    let wait: ResultOptions;
    try {
      wait = this.host.waitOptions(options);
    } catch (error) {
      return Promise.reject(error);
    }
    return session
      .deallocate(this.id, { signal: wait.signal, timeoutMs: wait.timeoutMs })
      .catch((error: unknown) => {
        // The statement died with the connection (a close queued before it).
        if (session.state === 'closed' && (error as AseError).code === 'ECLOSED') return;
        throw error;
      });
  }

  /** `close()`, for `await using`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
