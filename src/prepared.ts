// Prepared statements (docs/protocol/03 §4, D48): what `conn.prepare()`
// resolves with. A thin face over the session's DYNAMIC requests, made
// through the connection that prepared it, so a released pooled handle
// or an ended transaction stops it as it stops that connection.

import { AseError } from './errors.ts';
import { WAIT_OPTIONS, waitOptions } from './request-checks.ts';
import type { Execution, PingOptions, QueryResult, RequestOptions, Row } from './result.ts';
import { type SessionAccess, tryLive, tryOwner } from './session/access.ts';
import { ExecutionStream } from './session/execution.ts';
import type { Prepared, Session, SqlRequest } from './session/session.ts';
import { paramInput } from './sql/binding.ts';
import type { Params } from './sql/placeholders.ts';
import { bindPrepared, type PreparedText } from './sql/prepared.ts';
import type { ColumnMetadata } from './types/column-metadata.ts';
import { type AseTypeName, typeName } from './types/column-metadata.ts';

/**
 * Placeholder types a string value is sent as by the driver, as the
 * server won't convert a string to a number (error 257): integers and
 * floats.
 */
const NUMERIC_TYPES: ReadonlySet<AseTypeName> = new Set<AseTypeName>([
  'tinyint',
  'smallint',
  'int',
  'bigint',
  'unsigned smallint',
  'unsigned int',
  'unsigned bigint',
  'real',
  'float',
]);

/** Exact placeholder types: a string for one goes as a numeric of its own scale. */
const EXACT_TYPES: ReadonlySet<AseTypeName> = new Set<AseTypeName>([
  'numeric',
  'decimal',
  'money',
  'smallmoney',
]);

/**
 * How a statement ASE wouldn't precompile (error 7332) runs instead: as
 * `conn.query()` runs it, the request for `params` and `options`.
 */
export type LanguageFallback = (
  params: Params | undefined,
  options: RequestOptions | undefined,
) => SqlRequest;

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
  /**
   * Its parameters, one per placeholder, typed as the server inferred
   * them; empty when it isn't {@link precompiled}.
   */
  readonly parameters: readonly ParameterMetadata[];
  /**
   * The server compiled it. `false` for a statement ASE won't precompile
   * (error 7332: a `?` outside a WHERE clause, a SET or VALUES, such as
   * `select ? as x` or `exec p ?`): it runs as `conn.query()` runs it,
   * each time, as SAP's jConnect does.
   */
  readonly precompiled: boolean;
  /**
   * The columns of the first result set it returns, as the server
   * described them at the prepare; empty for a statement that returns
   * none.
   */
  readonly columns: readonly ColumnMetadata[];
  /** How the connection that prepared it reaches the session. */
  private readonly access: SessionAccess;
  private readonly text: PreparedText;
  private readonly id: string;
  private readonly language: LanguageFallback | undefined;
  /** The session it was prepared on: its id means nothing on another. */
  private readonly session: Session;
  private closing: Promise<void> | undefined;
  /** `close()` has been called: executions are refused, even while a failed deallocation awaits a retry. */
  private closeRequested = false;

  /**
   * Use `conn.prepare()`. `prepared` is what the server prepared, or a
   * fallback where it wouldn't.
   */
  constructor(
    access: SessionAccess,
    session: Session,
    sql: string,
    text: PreparedText,
    prepared: Prepared | LanguageFallback,
  ) {
    this.access = access;
    this.session = session;
    this.sql = sql;
    this.text = text;
    if (typeof prepared === 'function') {
      this.precompiled = false;
      this.language = prepared;
      this.id = '';
      this.columns = [];
      this.parameters = [];
      return;
    }
    this.precompiled = true;
    this.language = undefined;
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
    if (this.closeRequested) return true;
    if (this.precompiled) return !this.session.hasPrepared(this.id);
    // Gone with its connection: closed, or released to its pool.
    return tryLive(this.access) !== this.session || this.session.state === 'closed';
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
   * ({@link parameters}). It won't convert a string to a number (error
   * 257), so the driver does: an untyped string for an integer or float
   * placeholder is sent as that type, and one for a numeric, decimal or
   * money placeholder as a numeric of its own scale, which the server
   * then converts as it does a typed value (241 for too many decimals);
   * `EPARAM` if it isn't a number. A typed value goes as typed.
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
  async query<R>(params?: Params, options?: RequestOptions): Promise<QueryResult<R>> {
    const execution = this.start<R>(params, options);
    return this.access.traced(this.sql, undefined, () => execution.collect());
  }

  /**
   * Runs the statement as {@link query} does, and streams its results as
   * `conn.execute()` does. Errors are thrown by the iteration, never by
   * the call.
   */
  execute<R = unknown[]>(
    params: Params | undefined,
    options: RequestOptions & { readonly rowMode: 'array' },
  ): Execution<R>;
  execute<R = Row>(params?: Params, options?: RequestOptions): Execution<R>;
  execute<R>(params?: Params, options?: RequestOptions): Execution<R> {
    return ExecutionStream.attempt(() => this.start<R>(params, options));
  }

  private start<R>(
    params: Params | undefined,
    options: RequestOptions | undefined,
  ): ExecutionStream<R> {
    if (this.closeRequested) {
      throw new AseError('ECLOSED', 'the prepared statement has been closed');
    }
    const session = this.access.forRequest();
    if (session !== this.session) {
      throw new AseError('ECLOSED', 'the prepared statement belongs to another session');
    }
    // The same checks of the values whichever way it runs.
    const values = bindPrepared(this.text, params);
    if (this.language !== undefined) return session.execute<R>(this.language(params, options));
    const resultOptions = this.access.resultOptions(options);
    return session.executePrepared<R>({
      id: this.id,
      params: values.map(({ label, value }, i) =>
        paramInput('', label, this.asPlaceholder(i, value)),
      ),
      ...resultOptions,
    });
  }

  /**
   * An untyped string for a numeric placeholder, typed (see {@link
   * query}): an integer or float one as the placeholder's type, an exact
   * one (numeric, decimal, money) as a numeric of the string's own
   * precision and scale, so the server compares or converts the value as
   * written, never a rounded one.
   */
  private asPlaceholder(index: number, value: unknown): unknown {
    const param = this.parameters[index];
    if (typeof value !== 'string' || param === undefined) return value;
    if (EXACT_TYPES.has(param.type)) return { type: 'numeric', value };
    return NUMERIC_TYPES.has(param.type) ? { type: param.type, value } : value;
  }

  /**
   * Deallocates the statement on the server once the requests before it
   * on the connection have finished; executions made after reject with
   * `ECLOSED`. Calling it again returns the same promise. Resolves at once
   * when the connection has closed, or has been released to its pool
   * (which deallocates it), or is closing. Rejects as `conn.ping()` does
   * (`options` bound it), the statement closed all the same; calling it
   * again then tries the deallocation again. Options that can't be right
   * reject at once, whatever the state (a `TypeError` or `RangeError`, as
   * for every method), and leave the statement open.
   */
  close(options?: PingOptions): Promise<void> {
    // Checked first, as every method's options are, whether or not there
    // turns out to be anything to deallocate.
    try {
      waitOptions(options, WAIT_OPTIONS);
    } catch (error) {
      return Promise.reject(error);
    }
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

  private async deallocate(options: PingOptions | undefined): Promise<void> {
    const session = tryOwner(this.access);
    if (
      !this.precompiled ||
      session === undefined ||
      session !== this.session ||
      session.state === 'closed' ||
      session.state === 'closing' ||
      !session.hasPrepared(this.id)
    ) {
      return;
    }
    const wait = this.access.waitOptions(options);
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
