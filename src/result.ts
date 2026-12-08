// What a query or a procedure call returns (docs/research/ecosystem.md
// §4.3): its result sets, row counts, messages, return status and output
// parameters, or the same as a stream of events; and the options that
// shape them.

import type { ServerMessage } from './errors.ts';
import type { IsolationLevel } from './session/transaction.ts';
import type { ColumnMetadata } from './types/column-metadata.ts';
import type { TypeOptions } from './types/type-options.ts';

/**
 * A row in `object` mode: the values by column name. Where two columns
 * share a name (`select a.id, b.id`), the later one wins; an unnamed
 * expression's name is the empty string.
 */
export type Row = Record<string, unknown>;

/**
 * How rows come back: `object` ({@link Row}) or `array` (the values in
 * column order, which keeps every column whatever its name).
 */
export type RowMode = 'object' | 'array';

/**
 * What a server error does to a request: `throw` rejects (`query()`) or
 * throws at the end of the stream (`execute()`) with a `ServerError`;
 * `report` resolves with the results all the same, the error among the
 * messages (severity above 10).
 */
export type ErrorMode = 'throw' | 'report';

/** Options for one request. */
export interface RequestOptions {
  /** Default: the connection's `rowMode`, `object` unless set. */
  readonly rowMode?: RowMode | undefined;
  /**
   * What 64-bit integers, decimals and dates decode to. Each choice made
   * here overrides the connection's (`ConnectOptions.types`); the rest
   * are the connection's.
   */
  readonly types?: TypeOptions | undefined;
  /**
   * `throw` (the default): when the server reports an error, the request
   * fails with a `ServerError` once the whole response is in. `report`:
   * it succeeds with whatever the batch returned, every result set
   * around a failing statement kept, and the errors among its messages
   * (severity above 10), as `message` events when streamed. What isn't
   * the server's (a closed connection, a cancel, a timeout) fails it
   * either way.
   */
  readonly errors?: ErrorMode | undefined;
  /**
   * For `execute()`: how many events (rows, mostly) may wait for the
   * application before the driver stops reading from the server, which
   * then waits too; it reads again once half of them have been taken.
   * Up to one packet's worth more can arrive past it. Default 1000; a
   * whole number, 0 to stop as soon as one waits.
   */
  readonly highWaterMark?: number | undefined;
  /**
   * Cancels the request when it aborts, as `cancel()` does: a request
   * still queued is never sent, one in flight is stopped on the server,
   * and it fails with `ECANCEL`, the signal's reason as its `cause`.
   * `AbortSignal.timeout(ms)` bounds the whole wait, the queue included.
   */
  readonly signal?: AbortSignal | undefined;
  /**
   * Time allowed for the request, in ms, from when it is sent until its
   * whole response has been read; then it is cancelled and fails with
   * `ETIMEOUT`, the connection staying usable. Waiting for the requests
   * before it doesn't count, nor does the time reading is paused because
   * a streamed result's reader hasn't kept up (`highWaterMark`): it
   * measures the server, not the reader, so it won't end an execution
   * nobody reads. For a deadline on the whole request, reading included,
   * pass `signal: AbortSignal.timeout(ms)`.
   * 0 for none.
   * Default: the connection's `requestTimeoutMs`, none unless set.
   */
  readonly timeoutMs?: number | undefined;
}

/** Options for `ping()`: how to bound it, as for any request. */
export type PingOptions = Pick<RequestOptions, 'signal' | 'timeoutMs'>;

/** Options for `transaction()`. */
export interface TransactionOptions {
  /**
   * The transaction's isolation level, 0 to 3 (`IsolationLevel`): sent as
   * `set transaction isolation level` before `begin tran`, and the
   * session's level (`session.isolationLevel`) put back when it ends.
   * Default: the session's. Not for a nested transaction.
   */
  readonly isolationLevel?: IsolationLevel | undefined;
}

/** Options for `beginTransaction()`: its isolation level, and how to bound the request. */
export interface BeginTransactionOptions extends TransactionOptions, PingOptions {}

/** Options for `rollback()`. */
export interface RollbackOptions extends PingOptions {
  /**
   * Roll back to this savepoint (`savepoint()`), not the whole
   * transaction, which stays open.
   */
  readonly savepoint?: string | undefined;
}

/** Options for one procedure call. */
export interface ProcedureOptions extends RequestOptions {
  /**
   * Compile a new plan for this call, as `exec ... with recompile` does,
   * rather than reuse the procedure's cached one (03 §3.1).
   */
  readonly recompile?: boolean | undefined;
}

/**
 * What a result set of COMPUTE rows summarizes: a `compute` clause of the
 * `select` whose rows come before it (03 §5.3).
 */
export interface ComputeInfo {
  /** The clause's id, the same in each of its result sets. */
  readonly id: number;
  /**
   * The names of the `select`'s columns in the clause's `by` list, in
   * order: the group it sums up is the rows just before it, which share
   * their values. Empty for a `compute` without `by`, which sums up every
   * row.
   */
  readonly by: readonly string[];
}

/**
 * The rows of one `select` (or other statement that returns rows).
 *
 * A `select` with a `compute` clause gives several, in the order the
 * server sends them, as jConnect does: its rows up to a COMPUTE row, a
 * result set of that one row with {@link compute} set, then a result set
 * with the next rows, and so on. A `compute ... by` clause so gives a
 * result set of rows and one of totals for each group; one without `by`,
 * one result set of totals at the end.
 */
export interface ResultSet<R = Row> {
  /** The columns, without the hidden ones the server adds in browse mode. */
  readonly columns: readonly ColumnMetadata[];
  readonly rows: R[];
  /**
   * Set when its rows are COMPUTE rows: the totals of a `compute` clause.
   * Its columns are the clause's aggregates, named as written (`sum(price)`).
   */
  readonly compute?: ComputeInfo;
}

export interface QueryResult<R = Row> {
  /**
   * One per statement that returned rows, even none, in order, and more
   * for a `select` with a `compute` clause (see {@link ResultSet}).
   * Statements that return no rows (DML, `set`, `print`...) have none.
   */
  readonly resultSets: ResultSet<R>[];
  /**
   * The first statement's rows, or none: its result set's, and when its
   * `compute ... by` split them, those of every group (its COMPUTE rows
   * aside).
   */
  readonly rows: R[];
  /**
   * A count for each statement the server reported one for, in order,
   * statements inside procedures and triggers included: the rows changed
   * by DML, the rows a `select` returned (its COMPUTE rows included, in
   * one count) or assigned (`select @v = ...`), and inside a procedure
   * statements such as `return`. Not one per statement: DDL, `set`,
   * `print` and everything under `set nocount on` give none. An `insert`
   * into a table whose trigger updates 3 rows gives `[3, 1]`, the
   * trigger's first: for "rows affected", see {@link statementCounts}.
   */
  readonly rowCounts: number[];
  /**
   * A count for each of the request's own statements (DONE and DONEPROC
   * tokens), those of statements inside triggers left out, as jConnect
   * reports with `IGNORE_DONE_IN_PROC=true`: that `insert` gives `[1]`.
   * A procedure the request runs (`exec p`, a procedure call, a prepared
   * statement, which runs as one) counts as one statement: the last count
   * of its own statements, which comes after its triggers' (jConnect's
   * `executeUpdate()` gives the same). For "rows affected", use this.
   */
  readonly statementCounts: number[];
  /** Every message, in order: `print`, warnings and errors. */
  readonly messages: ServerMessage[];
  /** The `return` status of the last procedure the batch ran, if any. */
  readonly returnStatus?: number;
  /**
   * A procedure call's output parameters ({@link ProcedureResult}), also in
   * a `ServerError`'s `partial`; a query has none.
   */
  readonly outputParams?: Record<string, unknown>;
}

/** Options for `executeMany()`. */
export type BatchOptions = Pick<RequestOptions, 'types' | 'errors' | 'signal' | 'timeoutMs'>;

/** A message about one row of an `executeMany()` batch. */
export interface BatchRowError {
  /**
   * The index of the row in the rows given, or `undefined` when the
   * statement failed before running any row (it doesn't compile: a
   * missing table, a syntax error).
   */
  readonly row: number | undefined;
  /** The error (severity above 10), or what the server said when a row failed without one. */
  readonly error: ServerMessage;
}

/**
 * What `executeMany()` returns: the statement's count for each row it
 * ran. A `QueryResult` whose `rowCounts` are by row, so that a
 * `ServerError`'s `partial` can carry it; a batch returns no result sets.
 */
export interface BatchResult extends QueryResult<never> {
  /**
   * For each row the server ran, by its index in the rows given: the rows
   * its statement changed, 0 when it failed, -1 when the server didn't
   * count (`set nocount on`). Shorter than the rows given when the server
   * stopped the batch part-way (`rowsRun` says where).
   */
  readonly rowCounts: number[];
  /** The same as {@link rowCounts}: a trigger's counts are never in them. */
  readonly statementCounts: number[];
  /** How many of the rows the server ran: `rowCounts.length`. */
  readonly rowsRun: number;
  /** The rows that failed, and why, in order: one entry per error message. */
  readonly rowErrors: BatchRowError[];
}

/**
 * A result set starts (`resultSet` counts them from 0): its columns, as in
 * {@link ResultSet}. Its rows follow, up to the next `columns` or `done`:
 * a `select` with a `compute` clause gives several result sets before its
 * one `done`, whose count includes every one of their rows.
 */
export interface ColumnsEvent {
  readonly kind: 'columns';
  readonly resultSet: number;
  readonly columns: readonly ColumnMetadata[];
  /** Set when its rows are COMPUTE rows, as in {@link ResultSet.compute}. */
  readonly compute?: ComputeInfo;
}

/** A row of the result set `resultSet`. */
export interface RowEvent<R = Row> {
  readonly kind: 'row';
  readonly resultSet: number;
  readonly row: R;
}

/**
 * A statement, or a procedure the batch ran, ended (a DONE, DONEPROC or
 * DONEINPROC, 03 §5.5), and with it the result sets it returned, if any.
 * Not one per statement: DDL and `set` may give none, and a statement
 * whose error carries extra data gives two.
 */
export interface DoneEvent {
  readonly kind: 'done';
  /**
   * The rows it changed, returned or assigned, when the server counted
   * them (as in {@link QueryResult.rowCounts}).
   */
  readonly rowCount?: number;
  /**
   * The token that ended it (03 §5.5): `DONE` for a statement of the
   * request itself, `DONEINPROC` for one inside a procedure or a trigger,
   * `DONEPROC` for the end of a procedure (one the request ran, or one
   * that called; the token doesn't say how deep).
   */
  readonly token: 'DONE' | 'DONEPROC' | 'DONEINPROC';
  /** More follows: false only on the last event of the request. */
  readonly more: boolean;
  /** It failed: an error message normally came just before. */
  readonly error: boolean;
  /** A transaction is open after it. */
  readonly inTransaction: boolean;
}

/** A message from the server: a `print`, a warning, or an error (severity above 10). */
export interface ServerMessageEvent {
  readonly kind: 'message';
  readonly message: ServerMessage;
}

/** The `return` status of a procedure the batch ran. */
export interface ReturnStatusEvent {
  readonly kind: 'returnStatus';
  readonly value: number;
}

/**
 * What a streamed request returns, in the order the server sent it: a
 * result set's `columns`, its `row`s, then its `done`; and between them
 * `message`s and procedures' `returnStatus`. Switch on `kind`.
 */
export type ResultEvent<R = Row> =
  | ColumnsEvent
  | RowEvent<R>
  | DoneEvent
  | ServerMessageEvent
  | ReturnStatusEvent;

/** What a procedure call returns: a {@link QueryResult}, and the procedure's output parameters. */
export interface ProcedureResult<R = Row> extends QueryResult<R> {
  /**
   * The procedure's `return` status: 0 when it has no `return`, negative
   * when the server couldn't run it (-6 for a missing procedure or
   * parameter). ASE always sends one for a call.
   */
  readonly returnStatus?: number;
  /**
   * The values of the parameters given as output (`sql.Output(type)`), as
   * the procedure left them, keyed as `params` gives them: by name for an
   * object (`{ total: sql.Output(sql.Int) }` → `{ total: 42 }`), by index
   * for an array (`[5, sql.Output(sql.Int)]` → `{ 1: 42 }`). Empty when
   * there are none, and when the procedure stopped before returning them.
   */
  readonly outputParams: Record<string, unknown>;
}

/**
 * A request whose results stream (`conn.execute()`): its events as they
 * arrive, read once, one of three ways.
 *
 * - `for await (const event of execution)`: every {@link ResultEvent}.
 * - `for await (const row of execution.rows())`: the rows of every result
 *   set, the messages kept in `messages`.
 * - `await execution.collect()`: the whole {@link QueryResult}, as
 *   `query()` resolves with it.
 *
 * Events wait in a queue for the reader; past `highWaterMark` of them,
 * the driver stops reading from the server until the reader catches up.
 * So an execution must be read to its end, or cancelled: one left unread
 * holds the connection, and the requests after it wait. That includes a
 * request on the same connection made inside the loop, which waits for
 * the loop that waits for it: use another connection for that. `await
 * using` cancels it at the end of its scope.
 *
 * When the server reports an error, the error comes as a `message` event,
 * and the iteration throws a `ServerError` at the end, after every event
 * (its `messages` are the errors: the rest came as events); `collect()`
 * rejects with it as `query()` does. With `errors: 'report'` neither
 * throws. Leaving the loop early (`break`, `return`, a throw) cancels
 * the request: the server is told to stop, and the next request on the
 * connection goes ahead once it has.
 */
export interface Execution<R = Row> extends AsyncIterable<ResultEvent<R>>, AsyncDisposable {
  /** Every event. Throws `TypeError` if the execution is already being read. */
  [Symbol.asyncIterator](): AsyncIterableIterator<ResultEvent<R>>;
  /** The rows of every result set. Throws `TypeError` if the execution is already being read. */
  rows(): AsyncIterableIterator<R>;
  /**
   * Every event, into a {@link QueryResult}. Rejects as `query()` does,
   * and with `TypeError` if the execution is already being read.
   */
  collect(): Promise<QueryResult<R>>;
  /**
   * Stops the request: drops the events waiting, and the reading ends
   * with `ECANCEL` (an iteration throws it, `collect()` rejects with it)
   * unless it has already ended. A request still queued is never sent,
   * and its reading ends at once. One in flight is cancelled on the
   * server, which stops what it was doing. The statements of the batch
   * that had finished stay done, but stopping one that changes data can
   * cost the whole transaction that was open: ASE then rolls it back, and
   * the error's message says so. The reading ends once the server has
   * acknowledged, when the connection is ready for the next request and
   * `inTransaction` is up to date. If the
   * server doesn't acknowledge within `cancelTimeoutMs`, the connection
   * is closed and the reading ends with `ECANCEL_TIMEOUT`.
   *
   * Resolves once the connection is done with the request; never rejects.
   */
  cancel(): Promise<void>;
  /**
   * The messages so far, in order: `print`, warnings and errors. Iterating
   * the events, which carry every message, keeps only the errors here, so
   * a script that prints a lot doesn't pile its output up in memory.
   */
  readonly messages: readonly ServerMessage[];
  /** `cancel()`, for `await using`: does nothing to an execution read to its end. */
  [Symbol.asyncDispose](): Promise<void>;
}
