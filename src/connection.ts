// The public connection (docs/research/ecosystem.md §4.3): `connect()` and
// the `Connection` it resolves with. A thin face over the session.

import { EventEmitter } from 'node:events';
import { type ConnectOptions, checkRowMode, resolveConfig } from './config.ts';
import { type QueryTraceContext, queryChannel } from './diagnostics.ts';
import { AseError, isAseError, type ServerMessage } from './errors.ts';
import type { Capabilities } from './protocol/capabilities.ts';
import type {
  ProcedureOptions,
  ProcedureResult,
  QueryResult,
  RequestOptions,
  Row,
} from './result.ts';
import { bindProcedureParams, type ProcedureParams } from './session/procedure.ts';
import {
  openSession,
  type ProcedureRequest,
  type ServerInfo,
  type Session,
  type SqlRequest,
} from './session/session.ts';
import { type BoundParameter, bindParameters, type Params } from './sql/placeholders.ts';
import { isStatement, type Statement } from './sql/statement.ts';
import { type ParamInput, snapshotParam } from './types/param-encoder.ts';
import { isTypedParam } from './types/param-types.ts';
import { resolveTypeMapping } from './types/type-options.ts';

export interface ConnectionEvents {
  /**
   * The connection closed. `error` says why when it wasn't `close()` or a
   * `destroy()` without reason: the server dropped it (`ECLOSED`), the
   * socket failed (`ESOCKET`), or the server sent something that isn't TDS
   * (`EPROTOCOL`).
   */
  close: [error?: AseError];
  /**
   * A message from a request the driver made on its own (the logout, say),
   * which no caller would see otherwise. A query's messages are in its
   * result instead.
   */
  message: [message: ServerMessage];
}

export type ConnectionState = 'ready' | 'busy' | 'closing' | 'closed';

/**
 * Opens a connection: connects, logs in, and runs the setup batch (`set
 * textsize`, the `session` options, `use` for `database`, then `init`).
 * Rejects with an `AseError`: `ECONNECT` when the server can't be reached,
 * `ELOGIN` when it refuses the login (a `ServerError` with the server's
 * message, 4002 for a wrong password), `ETIMEOUT` past
 * `connectTimeoutMs`, `ECANCEL` when `signal` aborts, a `ServerError`
 * when the setup fails (911: no such database).
 */
export async function connect(options: ConnectOptions): Promise<Connection> {
  return new Connection(await openSession(resolveConfig(options)));
}

export class Connection extends EventEmitter<ConnectionEvents> {
  private readonly session: Session;

  /** Use {@link connect}. */
  constructor(session: Session) {
    super();
    this.session = session;
    session.onClose = (error) => this.emit('close', error);
    session.onMessage = (message) => this.emit('message', message);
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
   * A transaction was open when the last request ended: a `begin tran`
   * without its `commit`, or in chained mode a statement that reads or
   * changes a table (a `set`, a `print` or a select of variables begins
   * none).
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
   * stop it, a missing table does).
   *
   * Otherwise rejects with an `AseError`: `EPARAM` when the values don't
   * match the placeholders or one can't be sent as its type, `ECHARSET`
   * when `sql` or a value given a char type can't be sent in the session
   * charset (all before anything is sent), or what closed the connection
   * first: `ECLOSED`, `ESOCKET`, or `EPROTOCOL` for a response that isn't
   * valid TDS. A `TypeError` or `RangeError` for arguments that can't be
   * right.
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
  query<R>(
    sql: string | Statement,
    params?: Params,
    options?: RequestOptions,
  ): Promise<QueryResult<R>> {
    let text: string;
    let request: SqlRequest;
    try {
      let values: Params | undefined = params;
      if (typeof sql === 'string') {
        text = sql;
      } else if (isStatement(sql)) {
        if (params !== undefined) {
          throw new TypeError('a Statement carries its own parameters: leave params out');
        }
        text = sql.sql;
        values = sql.params;
      } else {
        throw new TypeError('sql must be a string, or a Statement from the sql tag');
      }
      const rowMode = options?.rowMode === undefined ? undefined : checkRowMode(options.rowMode);
      const types = resolveTypeMapping(options?.types, this.session.config.types);
      const bound = values === undefined ? undefined : bindParameters(text, values);
      request = {
        sql: bound?.sql ?? text,
        params: bound?.params.map(paramInput),
        rowMode,
        types,
      };
    } catch (error) {
      return Promise.reject(error);
    }
    return this.traced(text, undefined, () => this.session.query<R>(request));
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
   * varchar to a number (error 257): send a number as a number. A numeric
   * or decimal type needs the procedure's precision and scale
   * (`{ type: sql.Decimal(10, 2), value }`), or the call is `EPARAM`: ASE
   * 16.0 misreads a named numeric parameter of another size, storing
   * wrong values or dropping the connection.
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
   * `options.recompile` compiles a new plan for this call; `rowMode` and
   * `types` are as for {@link query}.
   *
   * When the server reports an error, rejects with a `ServerError` once
   * the whole response is in, as {@link query} does, with what the call
   * returned as `partial`: a missing procedure (2812) or parameter (201),
   * or an error inside the procedure, its `procedure` and `line` saying
   * where. A `raiserror` doesn't stop the procedure, so `partial` then has
   * its return status and output parameters too.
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
  callProcedure<R>(
    procedure: string,
    params?: ProcedureParams,
    options?: ProcedureOptions,
  ): Promise<ProcedureResult<R>> {
    let request: ProcedureRequest;
    try {
      if (typeof procedure !== 'string' || procedure === '') {
        throw new TypeError('procedure must be the name of a procedure, a non-empty string');
      }
      const recompile = options?.recompile;
      if (recompile !== undefined && typeof recompile !== 'boolean') {
        throw new TypeError(`options.recompile must be a boolean, not ${typeof recompile}`);
      }
      const rowMode = options?.rowMode === undefined ? undefined : checkRowMode(options.rowMode);
      const types = resolveTypeMapping(options?.types, this.session.config.types);
      request = {
        procedure,
        params: bindProcedureParams(params),
        recompile,
        rowMode,
        types,
      };
    } catch (error) {
      return Promise.reject(error);
    }
    return this.traced(`exec ${procedure}`, procedure, () =>
      this.session.callProcedure<R>(request),
    );
  }

  /**
   * Runs `run` through the `sybase-ase-node:query` tracing channel when it
   * has subscribers, with `sql` (and `procedure`, for a call) in the context.
   */
  private traced<T extends QueryResult<unknown>>(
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
      connection: this,
      host,
      port,
      user,
      database: session.database,
      spid: session.spid,
    };
    return queryChannel.tracePromise(run, context);
  }

  /**
   * Logs out once the requests in flight have finished, and closes the
   * connection. Never rejects: if the logout fails, or the server doesn't
   * answer it within 2 s, the connection is destroyed instead.
   */
  close(): Promise<void> {
    return this.session.close();
  }

  /** Closes the connection now. Requests in flight reject with `ECLOSED`. */
  destroy(reason?: Error): void {
    let error: AseError | undefined;
    if (reason !== undefined) {
      error = isAseError(reason)
        ? reason
        : new AseError('ECLOSED', `the connection was destroyed: ${reason.message}`, {
            cause: reason,
          });
    }
    this.session.destroy(error);
  }

  /** `close()`, for `await using`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

/**
 * A bound parameter as the encoder takes it, named in errors by its `?` (1
 * first) or its `:name`, its value as it is now ({@link snapshotParam}):
 * the request may encode it only once those before it are done. An
 * output parameter is `EPARAM`: a language command returns none, and ASE
 * 16.0 reads a NULL flagged so as 0 (03 §2.2, LIVE).
 */
function paramInput({ name, key, value }: BoundParameter): ParamInput {
  const label = typeof key === 'number' ? `?${key + 1}` : `:${key}`;
  if (isTypedParam(value) && value.output !== undefined && value.output !== false) {
    throw new AseError(
      'EPARAM',
      `parameter ${label}: output parameters are for callProcedure(); a query returns none (assign the value to a variable and select it)`,
    );
  }
  return { name, value: snapshotParam(value), label };
}
