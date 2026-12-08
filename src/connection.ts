// The public connection (docs/research/ecosystem.md §4.3): `connect()` and
// the `Connection` it resolves with. A thin face over the session.

import { EventEmitter } from 'node:events';
import { checkKnownOptions, checkOptionsObject, type OptionNames } from './check.ts';
import {
  type ConnectOptions,
  checkErrorMode,
  checkHighWaterMark,
  checkRowMode,
  checkSignal,
  checkTimeout,
  resolveConfig,
} from './config.ts';
import { type QueryTraceContext, queryChannel } from './diagnostics.ts';
import { AseError, isAseError, ServerError, type ServerMessage } from './errors.ts';
import { PreparedStatement } from './prepared.ts';
import type { Capabilities } from './protocol/capabilities.ts';
import type {
  BatchOptions,
  BatchResult,
  BeginTransactionOptions,
  Execution,
  PingOptions,
  ProcedureOptions,
  ProcedureResult,
  QueryResult,
  RequestOptions,
  RollbackOptions,
  Row,
  TransactionOptions,
} from './result.ts';
import { type SessionAccess, tryLive } from './session/access.ts';
import { ExecutionStream } from './session/execution.ts';
import { openSession } from './session/open.ts';
import { bindProcedureParams, type ProcedureParams } from './session/procedure.ts';
import type {
  BatchRequest,
  ProcedureRequest,
  ResultOptions,
  ServerInfo,
  Session,
  SqlRequest,
  WaitOptions,
} from './session/session.ts';
import {
  beginTransaction,
  checkIsolationLevel,
  checkSavepoint,
  commitTransaction,
  type IsolationLevel,
  rollbackTransaction,
  runTransaction,
  saveTransaction,
  type TransactionScope,
} from './session/transaction.ts';
import { paramInput, refuseOutput } from './sql/binding.ts';
import {
  type BoundParameter,
  bindParameters,
  type Params,
  parameterBinder,
} from './sql/placeholders.ts';
import { preparedText } from './sql/prepared.ts';
import { isStatement, type Statement } from './sql/statement.ts';
import type { ParamInput } from './types/param-encoder.ts';
import { resolveTypeMapping, type TypeMapping } from './types/type-options.ts';
import { optionsFrom } from './url.ts';
import { noop } from './util.ts';

export interface ConnectionEvents {
  /**
   * The connection closed. `error` says why when it wasn't `close()` or a
   * `destroy()` without reason: the server dropped it (`ECLOSED`, also
   * when it stops part-way through a response, as for a killed session),
   * the socket failed (`ESOCKET`), the server sent something that isn't
   * TDS (`EPROTOCOL`) or a charset the driver can't convert (`ECHARSET`),
   * or it didn't acknowledge a cancel in time (`ECANCEL_TIMEOUT`). Emitted
   * once, with the error the request in flight fails with (for
   * `executeMany()`, a copy carrying `partial`, this one as its cause).
   */
  close: [error?: AseError];
  /**
   * A message from a request the driver made on its own (the logout, say),
   * which no caller would see otherwise. A query's messages are in its
   * result instead.
   */
  message: [message: ServerMessage];
}

/**
 * `ready` for a request; `busy` while one runs (the connect included);
 * `cancelling` from the moment one is cancelled on the server until the
 * server has acknowledged; `closing` during `close()`; then `closed`.
 */
export type ConnectionState = 'ready' | 'busy' | 'cancelling' | 'closing' | 'closed';

/**
 * Opens a connection: connects, logs in, and runs the setup batch (`set
 * textsize`, the `session` options, `use` for `database`, then `init`).
 * Rejects with an `AseError`: `ECONNECT` when the server can't be reached,
 * `ELOGIN` when it refuses the login (a `ServerError` with the server's
 * message, 4002 for a wrong password), `ETIMEOUT` past
 * `connectTimeoutMs`, `ECANCEL` when `signal` aborts, a `ServerError`
 * when the setup fails (911: no such database).
 *
 * Takes a connection URL in place of options (see
 * {@link parseConnectionUrl}): `connect('sybase://user:pw@host:5000/db')`,
 * and options that go with it as a second argument, which win over the
 * URL's: `connect(url, { appName: 'mine' })`.
 */
export async function connect(options: ConnectOptions): Promise<Connection>;
export async function connect(
  url: string | URL,
  options?: Partial<ConnectOptions>,
): Promise<Connection>;
export async function connect(options: ConnectOptions | string | URL): Promise<Connection>;
export async function connect(
  options: ConnectOptions | string | URL,
  more?: Partial<ConnectOptions>,
): Promise<Connection> {
  return new Connection(await openSession(resolveConfig(optionsFrom(options, more))));
}

/**
 * `connection.execute()` streaming into an execution made before there was
 * a connection for it: for `pool.execute()`, not part of the API.
 */
export let executeInto: <R>(
  connection: Connection,
  sql: string | Statement,
  params: Params | undefined,
  options: RequestOptions | undefined,
  into: ExecutionStream<R>,
) => ExecutionStream<R>;

export class Connection extends EventEmitter<ConnectionEvents> {
  protected readonly session: Session;
  private accessOnce: ConnectionAccess | undefined;
  /** A top-level `transaction()` runs on this connection. */
  private readonly transactionLock = { running: false };

  /**
   * Use {@link connect}. `listen`: hear the session's close and messages
   * (a pool hears them itself, and passes them on to who holds the
   * connection).
   */
  constructor(session: Session, listen = true) {
    super();
    this.session = session;
    if (listen) {
      session.onClose = (error) => this.emit('close', error);
      session.onMessage = (message) => this.emit('message', message);
    }
  }

  /**
   * How this handle reaches its session ({@link SessionAccess}): made on
   * first use, by {@link createAccess}, which each kind of handle supplies.
   */
  protected get access(): ConnectionAccess {
    this.accessOnce ??= this.createAccess();
    return this.accessOnce;
  }

  /** This handle's {@link access}: a plain connection's session, as it is. */
  protected createAccess(): ConnectionAccess {
    return new ConnectionAccess(this, this.session);
  }

  get state(): ConnectionState {
    const state = this.session.state;
    return state === 'loggingIn' ? 'busy' : state;
  }

  /** The server process id: `@@spid`, and what `sp_who` and `kill` know the session by. */
  get spid(): number {
    return this.session.spid;
  }

  get serverInfo(): ServerInfo {
    return this.session.serverInfo;
  }

  /** The current database, as the server last reported it. */
  get database(): string {
    return this.session.database;
  }

  /**
   * A transaction was open when the last request ended (the server says
   * so at the end of each statement): a `begin tran` without its
   * `commit`, or in chained mode a statement that reads or changes a
   * table (on ASE 16.0 a `set`, a `print` or a select of variables begins
   * none; on 15.7 any `select` does). Still `true` after an error that
   * aborted only its statement (a duplicate key: the transaction goes
   * on); `false` once the server has rolled the transaction back (a
   * deadlock, an error that aborts the batch, sometimes a cancel).
   */
  get inTransaction(): boolean {
    return this.session.inTransaction;
  }

  /**
   * The session charset's ASE name: the client charset asked for (`utf8`
   * unless the `charset` option says otherwise), or the server's own when
   * it refused that, or what `set char_convert` changed it to.
   */
  get charset(): string {
    return this.session.charset;
  }

  /** The packet size the server chose, header included. */
  get packetSize(): number {
    return this.session.packetSize;
  }

  /**
   * What the server said while the connection opened, in the order it
   * said it: the login's messages, then the setup batch's (the session
   * options, `use` for `database`) and `init`'s. They come before
   * `connect()` resolves, so no `'message'` listener could hear them.
   * Worth checking:
   * - 4023: the password expires soon ("Your password will expire in 1.0 days.");
   * - 4017: the `language` asked for is unknown, and the server's default is used;
   * - 5701, 5703, 5704: the database, language and charset were set (informational).
   *
   * A pooled connection shows its session's: they were said when the
   * pool opened it, perhaps for an earlier holder.
   */
  get loginMessages(): readonly ServerMessage[] {
    return this.session.loginMessages;
  }

  /**
   * What the server granted of the capabilities the driver asked for, as
   * sets of bit numbers (docs/protocol/01 §5).
   */
  get serverCapabilities(): Capabilities {
    return this.session.serverCapabilities;
  }

  /**
   * Runs `sql`, any number of statements, once the requests before it have
   * finished (one at a time per connection), and resolves with every
   * result set, row count and message.
   *
   * `params` are the values of its placeholders, sent apart from the SQL
   * text so they never become SQL (03 §2.2): an array for `?`s, in order,
   * or an object for `:name`s, by name. Placeholders inside string
   * literals, quoted or bracketed identifiers and comments aren't
   * placeholders. Each value's type is inferred (a number as int or
   * float, a string as varchar, a Buffer as varbinary, a Date as
   * bigdatetime...), or given as `{ type: sql.Decimal(10, 2), value }`;
   * strings and buffers of any size work. The values are taken as they
   * are at the call: a Buffer changed after it doesn't change what is
   * sent. Without `params`, the SQL is sent as it is, `?`s and all. `sql`
   * may instead be a `Statement` from the `sql` tag, which carries its own
   * values: then leave `params` out. Output parameters are for procedure
   * calls: `{ ..., output: true }` is `EPARAM` here.
   *
   * Rows are objects unless `options.rowMode` (or the connection's
   * `rowMode`) is `array`. With `rowMode: 'array'` in `options` the rows
   * are typed `unknown[]`; set on the connection, name the type:
   * `query<unknown[]>(sql)`. `options.types` overrides the connection's
   * `types` choice by choice: what 64-bit integers, decimals and dates
   * decode to, and which fields of a Date parameter are its time.
   *
   * When the server reports an error (severity above 10), or that a
   * statement failed, rejects with a `ServerError` once the whole response
   * is in, so the connection stays usable. Its `messages` holds every
   * message, and `partial` what the batch returned: the result sets before
   * the error, and after it when the batch went on (`raiserror` doesn't
   * stop it, a missing table does). With `options.errors: 'report'` it
   * resolves with that result instead, the errors among its `messages`.
   *
   * `options.signal` cancels the request when it aborts, and
   * `options.timeoutMs` (or the connection's `requestTimeoutMs`) when it
   * takes longer, counted from when it is sent: the server is told to
   * stop, and the request rejects with `ECANCEL` or `ETIMEOUT` once it has
   * acknowledged, the connection ready for the next request. The
   * statements of the batch that had finished stay done, but
   * stopping a statement that changes data can cost the whole transaction
   * that was open: ASE then rolls it back, and the error's message says
   * so. Check `inTransaction` after a cancel. A
   * request still queued is never sent, and rejects at once. If the
   * server doesn't acknowledge within `cancelTimeoutMs`, the connection is
   * closed and the request rejects with `ECANCEL_TIMEOUT`: rarely, ASE
   * acknowledges a `waitfor` cancelled as it starts only when it ends.
   *
   * Otherwise rejects with an `AseError`: `EPARAM` when the values don't
   * match the placeholders or one can't be sent as its type, `ECHARSET`
   * when `sql` or a value given a char type can't be sent in the session
   * charset (all before anything is sent), or what closed the connection
   * first: `ECLOSED` (the server closed it, also part-way through the
   * response, as it does to a killed session), `ESOCKET`, or `EPROTOCOL`
   * for a response that isn't valid TDS. A request still queued when the
   * connection closes, or made after, rejects with `ECLOSED`, the error
   * that closed it as its `cause`. A `TypeError` or `RangeError` for
   * arguments that can't be right.
   *
   * The same as `execute(sql, params, options).collect()` ({@link execute}).
   *
   * Traced on the `sybase-ase-node:query` diagnostics_channel tracing
   * channel ({@link QueryTraceContext}) while it has subscribers.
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
  async query<R>(
    sql: string | Statement,
    params?: Params,
    options?: RequestOptions,
  ): Promise<QueryResult<R>> {
    const session = this.access.forRequest();
    const [text, request] = this.sqlRequest(sql, params, options);
    return this.access.traced(text, undefined, () => session.execute<R>(request).collect());
  }

  /**
   * Runs `sql` as {@link query} does, and streams its results: an
   * {@link Execution}, whose events (a result set's `columns`, its `row`s
   * and `done`, `message`s, `returnStatus`) arrive as the server sends
   * them, so a result of any size can be read in bounded memory.
   *
   * ```ts
   * for await (const event of conn.execute('select * from big', [], { highWaterMark: 500 })) {
   *   if (event.kind === 'row') write(event.row);
   * }
   * ```
   *
   * Read it once: iterate it, iterate `rows()`, or `collect()` it (which
   * is {@link query}). While more than `options.highWaterMark` events
   * (default 1000) wait to be read, the driver stops reading from the
   * server, which then waits too; so read it to its end or cancel it, or
   * the connection stays held and the requests after it wait. Don't make
   * another request on this connection inside the loop: it waits for the
   * loop, which waits for it (use a second connection). Leaving the
   * loop early (`break`, `return`, a throw) cancels the request: the
   * server is told to stop, and the next request goes ahead once it has.
   * `options.signal` and `options.timeoutMs` cancel it as they do
   * {@link query}; the loop then throws `ECANCEL` or `ETIMEOUT`. The
   * timeout doesn't count the time reading is stopped for the loop: a
   * slow reader isn't timed out, only a slow server.
   *
   * Errors the server reports arrive as `message` events, and the loop
   * throws the `ServerError` at the end, after every event (its
   * `messages` are the errors; the others came as events); with
   * `options.errors: 'report'` it ends normally. A value that can't be
   * sent, a closed connection or a response that isn't TDS throw at the
   * point the loop reaches, as they reject {@link query}: nothing is
   * thrown by the call itself. Its request is queued at the call, as
   * {@link query}'s is.
   *
   * Not traced on the query channel yet.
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
    return this.executeInto<R>(sql, params, options, undefined);
  }

  static {
    executeInto = (connection, sql, params, options, into) =>
      connection.executeInto(sql, params, options, into);
  }

  /**
   * {@link execute}, streaming into `into` when given: an execution made
   * before there was a connection for it (`pool.execute()`), which then
   * fails with what fails the call.
   */
  private executeInto<R>(
    sql: string | Statement,
    params: Params | undefined,
    options: RequestOptions | undefined,
    into: ExecutionStream<R> | undefined,
  ): ExecutionStream<R> {
    let request: SqlRequest;
    let session: Session;
    try {
      session = this.access.forRequest();
      [, request] = this.sqlRequest(sql, params, options);
    } catch (error) {
      if (into === undefined) return ExecutionStream.failed<R>(error);
      into.fail(error);
      return into;
    }
    return session.execute<R>(request, into);
  }

  /**
   * The request for `sql` and its values: the text as given, and the
   * request with placeholders rewritten. Throws what `query()` and
   * `execute()` fail with before anything is sent.
   */
  private sqlRequest(
    sql: string | Statement,
    params: Params | undefined,
    options: RequestOptions | undefined,
  ): [string, SqlRequest] {
    checkSql(sql, params);
    const [text, values] = typeof sql === 'string' ? [sql, params] : [sql.sql, sql.params];
    const resultOptions = this.access.resultOptions(options);
    const bound = values === undefined ? undefined : bindParameters(text, values);
    return [
      text,
      { sql: bound?.sql ?? text, params: bound?.params.map(boundInput), ...resultOptions },
    ];
  }

  /**
   * Calls the stored procedure `procedure` (`p`, `owner.p`, `db.owner.p`,
   * `db..p`, as `exec` takes it) once the requests before it have
   * finished, and resolves with every result set, row count and message,
   * its `return` status and its output parameters. It is sent as an RPC
   * (03 §3), so its parameters are never SQL, and their types reach the
   * procedure as they are.
   *
   * `params` are an array for positional parameters, in the procedure's
   * order (`undefined` sends NULL), or an object for named ones, by name:
   * `{ id: 5 }` or `{ '@id': 5 }`, which the server matches
   * case-sensitively on a case-sensitive server. Leave a parameter out, or
   * set it `undefined`, for its default; `null` sends NULL. Values are
   * inferred or typed as for {@link query}, and taken as they are at the
   * call; the server converts them to the procedure's types, but not from
   * varchar to a number (error 257): send a number as a number. A named
   * or output numeric or decimal parameter needs the procedure's
   * precision and scale (`{ type: sql.Decimal(10, 2), value }`), or the
   * call is `EPARAM`: ASE 16.0 misreads a named numeric parameter of
   * another size, storing wrong values or dropping the connection. A
   * positional input may leave them out; the server then converts it,
   * failing with 241 (too many decimals) or 247 (too many digits) where
   * the procedure's type can't hold it.
   *
   * An output parameter is `sql.Output(type)`, or `sql.Output(type,
   * value)` to pass a value in too (`{ type, value, output: true }`
   * alike); its value comes back in `outputParams`, keyed as `params`
   * gives it: by name, or by index for an array. Without a length, a char
   * or binary output is as long as the server returns; with one, the
   * server cuts it there. Only the parameters flagged as output come
   * back, and flagging one the procedure doesn't declare `output` is an
   * error (276). A text, unitext or image output is `EPARAM`: ASE returns
   * a LOB locator for it, which the driver can't read yet.
   *
   * `options.recompile` compiles a new plan for this call; `rowMode`,
   * `types`, `signal` and `timeoutMs` are as for {@link query}.
   *
   * When the server reports an error, rejects with a `ServerError` once
   * the whole response is in, as {@link query} does, with what the call
   * returned as `partial`: a missing procedure (2812) or parameter (201),
   * or an error inside the procedure, its `procedure` and `line` saying
   * where. A `raiserror` doesn't stop the procedure, so `partial` then has
   * its return status and output parameters too. With `options.errors:
   * 'report'` it resolves with that result instead.
   *
   * Otherwise rejects with an `AseError`: `EPARAM` when a value can't be
   * sent as its type, or the name is too long for the server (over 255
   * bytes needs DBRPC2, request capability 87); `ECHARSET` when the name
   * or a char value can't be sent in the session charset (all before
   * anything is sent); or `ECLOSED`, `ESOCKET`, `EPROTOCOL` as for
   * {@link query}. A `TypeError` or `RangeError` for arguments that can't
   * be right.
   *
   * Traced on the `sybase-ase-node:query` tracing channel as `exec
   * <procedure>`, with `procedure` set.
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
  async callProcedure<R>(
    procedure: string,
    params?: ProcedureParams,
    options?: ProcedureOptions,
  ): Promise<ProcedureResult<R>> {
    const session = this.access.forRequest();
    checkProcedureArgs(procedure, options);
    const request: ProcedureRequest = {
      procedure,
      params: bindProcedureParams(params),
      recompile: options?.recompile,
      ...this.access.resultOptions(options, PROCEDURE_OPTIONS),
    };
    return this.access.traced(`exec ${procedure}`, procedure, () =>
      session.callProcedure<R>(request),
    );
  }

  /**
   * Prepares `sql` on the server once the requests before it have
   * finished, and resolves with a {@link PreparedStatement} to run it
   * many times with different values (`query(params)`, `execute(params)`),
   * then `close()` it. ASE compiles the statement once, as a temporary
   * procedure, and each execution sends only the values (03 §4).
   *
   * Placeholders are `?`, or `:name` (not both), and ASE compiles them
   * only where it can tell their type from the SQL: in a WHERE clause,
   * the SET of an UPDATE, and the VALUES of an INSERT. Elsewhere (`select
   * ? as a`, `exec p ?`) ASE refuses to precompile it (error 7332), and
   * the statement runs as {@link query} runs it instead, each time, as
   * SAP's jConnect does: its `precompiled` is `false`. The tables a
   * precompiled statement names must exist when it is prepared (a temp
   * table too); a fallback one is checked only when it runs, in the
   * current database.
   *
   * Rejects with a `ServerError` when the server refuses the statement
   * otherwise (208 for a missing table, a syntax error), nothing left
   * prepared; with `EPARAM` for SQL with both kinds of placeholder;
   * `ECHARSET` when `sql` can't be sent in the session charset; and as
   * {@link ping} does (`options.signal`, `options.timeoutMs`, a closed
   * connection).
   */
  async prepare(sql: string, options?: PingOptions): Promise<PreparedStatement> {
    const session = this.access.forRequest();
    if (typeof sql !== 'string' || sql.trim() === '') {
      throw new TypeError('sql must be a non-empty string');
    }
    const text = preparedText(sql);
    const request = { sql: text.sql, ...this.access.waitOptions(options) };
    return session.prepare(request).then(
      async (prepared) => {
        const statement = new PreparedStatement(this.access, session, sql, text, prepared);
        if (prepared.params.length !== text.count) {
          // ASE saw other placeholders than the driver: the values would go to the wrong ones.
          await statement.close().catch(noop);
          throw new AseError(
            'EPARAM',
            `the server found ${prepared.params.length} placeholders in the statement where the driver found ${text.count}`,
          );
        }
        return statement;
      },
      (error: unknown) => {
        if (!(error instanceof ServerError) || error.number !== CANNOT_PRECOMPILE) throw error;
        return new PreparedStatement(
          this.access,
          session,
          sql,
          text,
          (params, requestOptions) => this.sqlRequest(sql, params, requestOptions)[1],
        );
      },
    );
  }

  /**
   * Runs `sql`, one `insert`, `update` or `delete` with placeholders, once
   * for each set of values in `rows`, in one round trip (a batched
   * language command, docs/protocol/03 §2.4): the fast way to insert or
   * change many rows, short of bulk copy.
   *
   * ```ts
   * const { rowCounts } = await conn.executeMany(
   *   'insert into people (id, name) values (?, ?)',
   *   [[1, 'Ann'], [2, 'Bob'], [3, null]],
   * );
   * ```
   *
   * Each row is values for the placeholders, as `params` is for
   * {@link query}: an array for `?`s, or an object for `:name`s, the same
   * kind in every row. ASE runs only a single DML statement this way, and
   * refuses anything else (error 16816): no `select`, no second statement,
   * no variables. One format describes each parameter in every row, so the
   * values of a parameter must have one. Integers of any size, untyped
   * numbers, and strings or buffers of any length are widened to the
   * widest, as no value changes; any other mix is `EPARAM` (a string in
   * one row and a number in another, a float and a typed numeric, two
   * numerics of other scales): give that parameter one type in every row
   * (`{ type: sql.Numeric(10, 2), value }`). A `null` takes the other rows'
   * type. Every value is checked before anything is sent. The rows go as
   * requests of one network packet each (a row bigger than that alone),
   * one after the other, without other requests between them.
   *
   * Resolves with `rowCounts`, the rows each row's statement changed, by
   * row: 0 for a row that failed, -1 when the server didn't count (`set
   * nocount on`). `rowErrors` lists the failed rows by index, with the
   * error: a row the server aborted with a warning only (3624, a numeric
   * truncated) is there with that warning, and a row a trigger rolled
   * back with a message of the driver's (number 0). With `errors: 'throw'`
   * (the default), a batch with an error rejects with a `ServerError`
   * once the whole response is in: the first error, `row` its row's index
   * (`undefined` when the statement failed before any row ran: a missing
   * table, a syntax error), and `partial` the result.
   *
   * Transactions: each row is a statement of its own. Outside a
   * transaction (and not in chained mode) each row commits as it runs, so
   * the rows before a failed one stay. An error that fails its statement
   * (a duplicate key, a constraint, NULL in a NOT NULL column) fails only
   * that row: the others run. An error that aborts the batch (a
   * conversion error, an arithmetic overflow) or a trigger's `rollback
   * transaction` stops it at that row: no later row runs (`rowsRun` says
   * how many did), and an open transaction is rolled back. Wrap the call
   * in {@link transaction} for all or nothing.
   *
   * `options.signal` and `options.timeoutMs` cancel it as they do
   * {@link query}: the rows that ran stay done (and committed, outside a
   * transaction). The error's `partial` is then the result so far: the
   * rows it counts ran; rows after them may have run too, unseen. Rejects
   * as {@link query} does otherwise; `EPARAM` also when the server can't
   * batch (it didn't grant request capability 99).
   *
   * ASE 15.7 (ESD#1 at least) ends the session when the first row of a
   * request aborts the batch: a conversion error or an overflow there
   * closes the connection (error 21, "Fatal Error 706"), as it does for
   * jConnect. Rows the server fails without aborting the batch (a
   * duplicate key), and ASE 16, are not affected.
   *
   * Traced on the `sybase-ase-node:query` tracing channel.
   */
  async executeMany(
    sql: string,
    rows: readonly Params[],
    options?: BatchOptions,
  ): Promise<BatchResult> {
    const session = this.access.forRequest();
    checkBatchArgs(sql, rows);
    const resultOptions = this.access.resultOptions(options, BATCH_OPTIONS);
    if (rows.length === 0) return emptyBatch();
    const bind = parameterBinder(sql);
    let text = sql;
    const bound = rows.map((row: Params, index) => {
      try {
        const statement = bind(row);
        if (statement.params.length === 0) {
          throw new AseError(
            'EPARAM',
            'the SQL has no placeholders: executeMany() runs a statement once per set of values for its ? or :name placeholders',
          );
        }
        if (index === 0) text = statement.sql;
        return statement.params.map(boundInput);
      } catch (error) {
        if (error instanceof AseError) {
          throw new AseError(error.code, `row ${index}: ${error.message}`, { cause: error });
        }
        if (error instanceof TypeError) {
          throw new TypeError(`row ${index}: ${error.message}`, { cause: error });
        }
        throw error;
      }
    });
    const request: BatchRequest = { sql: text, rows: bound, ...resultOptions };
    return this.access.traced(sql, undefined, () => session.executeMany(request));
  }

  /**
   * Cancels the request in flight, if there is one: a `query()`,
   * `callProcedure()` or `ping()` then rejects with `ECANCEL`, and an
   * `execute()` being read throws it. The server stops what it was doing,
   * as for a `signal` ({@link query}). It is whatever is in flight when
   * called: a call that comes late cancels the next request. Requests
   * still waiting for their turn are left alone, and go ahead.
   *
   * Resolves once the connection is done with the request, at once when
   * none is in flight; never rejects. If the server doesn't acknowledge
   * within `cancelTimeoutMs`, the connection is closed (`ECANCEL_TIMEOUT`).
   */
  cancel(): Promise<void> {
    const session = tryLive(this.access);
    if (session === undefined) return Promise.resolve();
    return session.cancel();
  }

  /**
   * A round trip to the server, once the requests before it have
   * finished: resolves when it has answered. It runs no SQL (it asks for a
   * session option, 03 §7.2), so it works whatever state the session is
   * in, begins no transaction and changes nothing.
   *
   * Rejects with what closed the connection (`ECLOSED`, `ESOCKET`...), or
   * as `options` bound it: `ECANCEL` when `signal` aborts, `ETIMEOUT`
   * after `timeoutMs` (default: the connection's `requestTimeoutMs`). On
   * a link that may have died silently, give it a timeout: an unanswered
   * ping otherwise waits for TCP to give up. Even so, on a dead link the
   * cancel that follows the timeout gets no acknowledgement either, so the
   * ping rejects with `ECANCEL_TIMEOUT` after `timeoutMs` plus
   * `cancelTimeoutMs`, and the connection is closed.
   */
  async ping(options?: PingOptions): Promise<void> {
    return this.access.forRequest().ping(this.access.waitOptions(options));
  }

  /**
   * Begins a transaction (`begin tran`), once the requests before it have
   * finished: the statements after it are undone by {@link rollback} or
   * kept by {@link commit}, and other sessions don't see what they
   * change until then. With `options.isolationLevel` (0 to 3), the
   * transaction runs at that level (`set transaction isolation level`
   * first, in the same request), and the `commit()` or `rollback()` that
   * ends it puts the session's back (`session.isolationLevel`, default 1).
   *
   * As in ASE, a transaction begun while one is open nests in it:
   * `@@trancount` goes up, a `commit()` only brings it down again until
   * the outermost one commits, and a `rollback()` undoes everything. For
   * work that should be undone alone, use a savepoint ({@link savepoint}),
   * or {@link transaction}, whose connection nests with one.
   *
   * Rejects as {@link query} does: `options.signal` and
   * `options.timeoutMs` bound it, and so does the connection's
   * `requestTimeoutMs`.
   */
  async beginTransaction(options?: BeginTransactionOptions): Promise<void> {
    const session = this.access.forRequest();
    const isolationLevel = isolationOf(options, BEGIN_OPTIONS);
    return beginTransaction(
      session,
      isolationLevel,
      this.access.waitOptions(options, BEGIN_OPTIONS),
    );
  }

  /**
   * Commits the open transaction (`commit tran`), once the requests
   * before it have finished, and puts the session's isolation level back
   * if the transaction had one of its own and is over. In a nested
   * transaction it commits nothing yet: it ends the innermost one. With no transaction
   * open it does nothing (ASE doesn't complain). Rejects as
   * {@link beginTransaction} does.
   */
  async commit(options?: PingOptions): Promise<void> {
    return commitTransaction(this.access.forRequest(), this.access.waitOptions(options));
  }

  /**
   * Rolls the open transaction back (`rollback tran`), once the requests
   * before it have finished: all of it, nested ones included, and puts
   * the session's isolation level back as {@link commit} does. With no
   * transaction open it does nothing. With `options.savepoint`, rolls
   * back only to that savepoint ({@link savepoint}), and the transaction
   * stays open; a savepoint the transaction doesn't have is a
   * `ServerError` (6401). Rejects as {@link beginTransaction} does.
   */
  async rollback(options?: RollbackOptions): Promise<void> {
    const session = this.access.forRequest();
    const savepoint =
      options?.savepoint === undefined ? undefined : checkSavepoint(options.savepoint);
    return rollbackTransaction(
      session,
      savepoint,
      this.access.waitOptions(options, ROLLBACK_OPTIONS),
    );
  }

  /**
   * Marks a savepoint in the open transaction (`save tran <name>`), once
   * the requests before it have finished: `rollback({ savepoint: name })`
   * undoes what came after it, and leaves the transaction open. A second
   * savepoint of the same name replaces the first. With no transaction
   * open it is a `ServerError` (628). Rejects as
   * {@link beginTransaction} does.
   */
  async savepoint(name: string, options?: PingOptions): Promise<void> {
    return saveTransaction(
      this.access.forRequest(),
      checkSavepoint(name),
      this.access.waitOptions(options),
    );
  }

  /**
   * Runs `fn` in a transaction: begins one, calls `fn` with a connection
   * for it, and commits once the promise `fn` returns resolves, or rolls
   * back if it rejects, rejecting with what it rejected with. Resolves
   * with what `fn` resolved with.
   *
   * ```ts
   * const id = await conn.transaction(async (tx) => {
   *   await tx.query('insert orders (customer) values (?)', [42]);
   *   const { rows } = await tx.query('select @@identity as id');
   *   return rows[0].id;
   * });
   * ```
   *
   * Make the transaction's requests through `tx`, and await them. `tx`
   * is this connection's session, but its requests are refused with
   * `ETRANSACTION`, unsent, once the transaction is no longer open when
   * their turn comes (the server rolled it back: a deadlock, an error that
   * aborts the batch, a cancel during DML), and once `fn` has settled; so
   * nothing meant for the transaction runs outside it, committed by
   * itself. Its `commit()`, `beginTransaction()` and `rollback()` of the
   * whole transaction are refused too: return from `fn` to commit, throw
   * to roll back (savepoints are fine). It emits no events. What runs on
   * the connection itself meanwhile runs in the transaction too (a pool's
   * `transaction()` gives `fn` a connection of its own).
   * `options.isolationLevel` is as for {@link beginTransaction}.
   *
   * `tx.transaction()` nests, with a savepoint: if its function rejects,
   * only its work is rolled back; otherwise it is left for the outer one
   * to commit. While it runs, `tx` refuses requests (they would come
   * after the savepoint, and go with it): await it, and the outer
   * `transaction()` rolls back and rejects if `fn` returns before it is
   * over. A nested one can't have an isolation level of its own, and
   * runs one at a time (`ETRANSACTION`). So does a `transaction()` on the
   * connection itself: it rejects with `ETRANSACTION` while another runs
   * on it, and when a transaction is already open as its turn comes (begun
   * with {@link beginTransaction} or SQL, or in chained mode by a
   * statement): commit or roll that back first.
   *
   * Rejects with `ETRANSACTION` when the transaction didn't last until
   * `fn` resolved (the server rolled it back, and nothing of it was
   * committed; or SQL `fn` ran ended it); when `fn` began a transaction
   * of its own (`begin tran`) and left it open, which the commit then ends
   * instead, so everything is rolled back; and when the commit was cut
   * short (a timeout, a lost connection) with the transaction gone, so
   * whether it committed is unknown. If the rollback fails, the
   * connection is closed (the server rolls back what was open when a
   * session ends) and the promise rejects with `fn`'s error all the same.
   * A failed begin or commit rejects as {@link query} does (a failed
   * commit is rolled back). The transaction's statements take the
   * connection's `requestTimeoutMs`.
   */
  async transaction<T>(
    fn: (tx: Connection) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    checkFunction(fn);
    const isolationLevel = isolationOf(options);
    const { access } = this;
    const open = (scope: TransactionScope): Connection =>
      new TransactionConnection(this.session, () => access.live(), scope);
    return runTransaction(access, this.transactionLock, open, fn, isolationLevel);
  }

  /**
   * Logs out once the requests in flight have finished, and closes the
   * connection. Never rejects: if the logout fails, or the server doesn't
   * answer it within 2 s, the connection is destroyed instead.
   *
   * An `execute()` left unread (never iterated, no `rows()` or
   * `collect()`) doesn't hold it: once it fills (`highWaterMark`) it is
   * cancelled, and reading it fails with `ECLOSED`. One being read, and a
   * request that is running, are waited for: so is an iterator dropped
   * part-way without `break` or `return()`, which can't be told from a
   * slow reader. Leave a loop with `break`, or cancel the execution.
   */
  close(): Promise<void> {
    const session = tryLive(this.access);
    if (session === undefined) return Promise.resolve();
    return session.close();
  }

  /** Closes the connection now. Requests in flight reject with `ECLOSED`. */
  destroy(reason?: Error): void {
    const session = tryLive(this.access);
    if (session === undefined) return;
    let error: AseError | undefined;
    if (reason !== undefined) {
      error = isAseError(reason)
        ? reason
        : new AseError('ECLOSED', `the connection was destroyed: ${reason.message}`, {
            cause: reason,
          });
    }
    session.destroy(error);
  }

  /** `close()`, for `await using`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

/**
 * The connection `transaction(fn)` gives `fn`: the same session, but its
 * requests are refused (`ETRANSACTION`, unsent) once the transaction is
 * over (`fn` has settled) or the server no longer has it open, checked
 * at each request's turn; and its own `transaction()` nests. Through it,
 * nothing meant for the transaction runs outside it unawares.
 */
class TransactionConnection extends Connection {
  private readonly scope: TransactionScope;
  private readonly outer: () => Session;

  constructor(session: Session, outer: () => Session, scope: TransactionScope) {
    super(session, false);
    this.outer = outer;
    this.scope = scope;
  }

  override get state(): ConnectionState {
    return this.usable() ? super.state : 'closed';
  }

  /** As {@link Connection.inTransaction}; `false` once its transaction is over. */
  override get inTransaction(): boolean {
    return this.usable() && super.inTransaction;
  }

  /**
   * Refused (`ETRANSACTION`): `transaction()` begins and ends the
   * transaction; nest with this connection's `transaction()`.
   */
  override async beginTransaction(): Promise<void> {
    throw ownedByTransaction('beginTransaction()', 'nest with tx.transaction()');
  }

  /** Refused (`ETRANSACTION`): return from the function to commit. */
  override async commit(): Promise<void> {
    throw ownedByTransaction('commit()', 'return from the function to commit');
  }

  /**
   * To a savepoint, as on any connection. The whole transaction is
   * refused (`ETRANSACTION`): throw from the function to roll back.
   */
  override async rollback(options?: RollbackOptions): Promise<void> {
    if (options?.savepoint === undefined) {
      throw ownedByTransaction('rollback() of the whole transaction', 'throw from the function');
    }
    return super.rollback(options);
  }

  protected override createAccess(): ConnectionAccess {
    return new TransactionAccess(this, this.session, this.outer, this.scope);
  }

  private usable(): boolean {
    return tryLive(this.access) !== undefined;
  }
}

/**
 * A plain connection's {@link SessionAccess}: its session, as it is, for
 * every use. Other handles' extend it.
 */
export class ConnectionAccess implements SessionAccess {
  /** The handle, for the trace context. */
  protected readonly connection: Connection;
  protected readonly session: Session;

  constructor(connection: Connection, session: Session) {
    this.connection = connection;
    this.session = session;
  }

  live(): Session {
    return this.session;
  }

  forRequest(): Session {
    return this.live();
  }

  owner(): Session {
    return this.live();
  }

  get scope(): TransactionScope | undefined {
    return undefined;
  }

  /** What every request made through the handle checks at its turn, if anything. */
  protected turnCheck(): (() => void) | undefined {
    return undefined;
  }

  resultOptions(
    options: RequestOptions | undefined,
    known: Readonly<Record<string, true>> = REQUEST_OPTIONS,
  ): ResultOptions {
    return {
      ...resultOptionsOf(options, this.session.config.types, known),
      check: this.turnCheck(),
    };
  }

  waitOptions(
    options: PingOptions | undefined,
    known: Readonly<Record<string, true>> = WAIT_OPTIONS,
  ): WaitOptions {
    return { ...waitOptions(options, known), check: this.turnCheck() };
  }

  /**
   * Runs `run` through the `sybase-ase-node:query` tracing channel when it
   * has subscribers, with `sql` (and `procedure`, for a call) in the context.
   */
  traced<T extends QueryResult<unknown>>(
    sql: string,
    procedure: string | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    if (!queryChannel.hasSubscribers) return run();
    const { session } = this;
    const { host, port, user } = session.config;
    const context: QueryTraceContext = {
      sql,
      ...(procedure !== undefined && { procedure }),
      connection: this.connection,
      host,
      port,
      user,
      database: session.database,
      spid: session.spid,
    };
    return queryChannel.tracePromise(run, context);
  }
}

/**
 * A transaction's handle's access: refused once the transaction is over,
 * its own requests also while a nested `transaction()` runs, each request
 * checked at its turn; prepared statements outlive the transaction.
 */
class TransactionAccess extends ConnectionAccess {
  private readonly outer: () => Session;
  private readonly transactionScope: TransactionScope;

  constructor(
    connection: Connection,
    session: Session,
    outer: () => Session,
    scope: TransactionScope,
  ) {
    super(connection, session);
    this.outer = outer;
    this.transactionScope = scope;
  }

  override live(): Session {
    this.transactionScope.checkActive();
    return this.outer();
  }

  override forRequest(): Session {
    this.transactionScope.checkRequest();
    return this.outer();
  }

  override owner(): Session {
    return this.outer();
  }

  override get scope(): TransactionScope {
    return this.transactionScope;
  }

  protected override turnCheck(): () => void {
    const session = this.outer();
    return () => this.transactionScope.checkTurn(session);
  }
}

/** "The untyped variable ? is allowed only in a WHERE clause..." (03 §4.2): ASE won't precompile it. */
const CANNOT_PRECOMPILE = 7332;

/** The options a request takes (`query()`, `execute()`, `executeMany()`...). */
export const WAIT_OPTIONS: OptionNames<PingOptions> = { signal: true, timeoutMs: true };
export const REQUEST_OPTIONS: OptionNames<RequestOptions> = {
  ...WAIT_OPTIONS,
  rowMode: true,
  types: true,
  errors: true,
  highWaterMark: true,
};
export const PROCEDURE_OPTIONS: OptionNames<ProcedureOptions> = {
  ...REQUEST_OPTIONS,
  recompile: true,
};
export const BATCH_OPTIONS: OptionNames<BatchOptions> = {
  ...WAIT_OPTIONS,
  types: true,
  errors: true,
};
const BEGIN_OPTIONS: OptionNames<BeginTransactionOptions> = {
  ...WAIT_OPTIONS,
  isolationLevel: true,
};
const ROLLBACK_OPTIONS: OptionNames<RollbackOptions> = { ...WAIT_OPTIONS, savepoint: true };
const TRANSACTION_OPTIONS: OptionNames<TransactionOptions> = { isolationLevel: true };

/**
 * What `options` says about a request's results, checked (throws what
 * the request would fail with: an option `known` doesn't name is a
 * `TypeError`), `defaults` filling in its `types`.
 */
export function resultOptionsOf(
  options: RequestOptions | undefined,
  defaults: TypeMapping,
  known: Readonly<Record<string, true>> = REQUEST_OPTIONS,
): ResultOptions {
  checkOptions(options, known);
  const rowMode = options?.rowMode === undefined ? undefined : checkRowMode(options.rowMode);
  const types = resolveTypeMapping(options?.types, defaults);
  const errors = options?.errors === undefined ? undefined : checkErrorMode(options.errors);
  const highWaterMark =
    options?.highWaterMark === undefined ? undefined : checkHighWaterMark(options.highWaterMark);
  return { rowMode, types, errors, highWaterMark, ...waitOptions(options, known) };
}

/** Throws a `TypeError` unless `options` is an object, or left out, naming only options of `known`. */
function checkOptions(options: object | undefined, known: Readonly<Record<string, true>>): void {
  checkOptionsObject(options);
  if (options !== undefined) checkKnownOptions('options', options, known);
}

/** What a transaction's connection rejects `what` with: `transaction()` ends the transaction. */
function ownedByTransaction(what: string, instead: string): AseError {
  return new AseError(
    'ETRANSACTION',
    `${what} can't be used on the connection transaction() gives its function, as transaction() ends the transaction: ${instead}`,
  );
}

/**
 * Throws a `TypeError` unless `sql` is a string, or a `Statement` from the
 * `sql` tag without `params` (it carries its own).
 */
export function checkSql(sql: unknown, params: unknown): asserts sql is string | Statement {
  if (typeof sql === 'string') return;
  if (!isStatement(sql)) {
    throw new TypeError('sql must be a string, or a Statement from the sql tag');
  }
  if (params !== undefined) {
    throw new TypeError('a Statement carries its own parameters: leave params out');
  }
}

/** Throws a `TypeError` unless `procedure` is a non-empty string and `options.recompile` a boolean, if given. */
export function checkProcedureArgs(
  procedure: unknown,
  options: ProcedureOptions | undefined,
): void {
  if (typeof procedure !== 'string' || procedure === '') {
    throw new TypeError('procedure must be the name of a procedure, a non-empty string');
  }
  const recompile = options?.recompile;
  if (recompile !== undefined && typeof recompile !== 'boolean') {
    throw new TypeError(`options.recompile must be a boolean, not ${typeof recompile}`);
  }
}

/** Throws a `TypeError` unless `executeMany()` got SQL text and an array of rows. */
export function checkBatchArgs(sql: unknown, rows: unknown): void {
  if (typeof sql !== 'string') throw new TypeError('sql must be a string');
  if (!Array.isArray(rows)) {
    throw new TypeError('rows must be an array of rows of values: arrays, or objects');
  }
}

/** Throws a `TypeError` unless `fn` is a function. */
export function checkFunction(fn: unknown): void {
  if (typeof fn !== 'function') throw new TypeError('fn must be a function');
}

/** `options.isolationLevel`, checked, and that `options` names only options of `known`. */
export function isolationOf(
  options: TransactionOptions | undefined,
  known: Readonly<Record<string, true>> = TRANSACTION_OPTIONS,
): IsolationLevel | undefined {
  checkOptions(options, known);
  const level = options?.isolationLevel;
  return level === undefined ? undefined : checkIsolationLevel('isolationLevel', level);
}

/** `options.signal` and `options.timeoutMs`, checked, and that `options` names only options of `known`. */
function waitOptions(
  options: PingOptions | undefined,
  known: Readonly<Record<string, true>>,
): PingOptions {
  checkOptions(options, known);
  const signal = options?.signal === undefined ? undefined : checkSignal(options.signal);
  const timeoutMs =
    options?.timeoutMs === undefined ? undefined : checkTimeout('timeoutMs', options.timeoutMs);
  return { signal, timeoutMs };
}

/** The result of a batch of no rows: nothing to send. */
function emptyBatch(): BatchResult {
  return {
    resultSets: [],
    rows: [],
    rowCounts: [],
    statementCounts: [],
    rowsRun: 0,
    rowErrors: [],
    messages: [],
  };
}

/**
 * A bound parameter as the encoder takes it ({@link paramInput}), named in
 * errors by its `?` (1 first) or its `:name`. An output parameter is
 * `EPARAM`: a language command returns none, and ASE 16.0 reads a NULL
 * flagged so as 0 (03 §2.2, LIVE).
 */
function boundInput({ name, key, value }: BoundParameter): ParamInput {
  const label = typeof key === 'number' ? `?${key + 1}` : `:${key}`;
  refuseOutput(label, value, 'a query returns none (assign the value to a variable and select it)');
  return paramInput(name, label, value);
}
