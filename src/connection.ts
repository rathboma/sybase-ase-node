// The public connection (docs/research/ecosystem.md §4.3): `connect()` and
// the `Connection` it resolves with. A thin face over the session.

import { EventEmitter } from 'node:events';
import { type ConnectOptions, checkRowMode, resolveConfig } from './config.ts';
import { type QueryTraceContext, queryChannel } from './diagnostics.ts';
import { AseError, isAseError, type ServerMessage } from './errors.ts';
import type { Capabilities } from './protocol/capabilities.ts';
import type { QueryResult, RequestOptions, Row } from './result.ts';
import { openSession, type ServerInfo, type Session } from './session/session.ts';
import { resolveTypeMapping, type TypeMapping } from './types/type-options.ts';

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
   * Rows are objects unless `options.rowMode` (or the connection's
   * `rowMode`) is `array`. With `rowMode: 'array'` in `options` the rows
   * are typed `unknown[]`; set on the connection, name the type:
   * `query<unknown[]>(sql)`. `options.types` overrides the connection's
   * `types` choice by choice: what 64-bit integers, decimals and dates
   * decode to.
   *
   * When the server reports an error (severity above 10), or that a
   * statement failed, rejects with a `ServerError` once the whole response
   * is in, so the connection stays usable. Its `messages` holds every
   * message, and `partial` what the batch returned: the result sets before
   * the error, and after it when the batch went on (`raiserror` doesn't
   * stop it, a missing table does).
   *
   * Otherwise rejects with an `AseError`: `ECHARSET` when `sql` can't be
   * sent in the session charset (before anything is sent), or what closed
   * the connection first: `ECLOSED`, `ESOCKET`, or `EPROTOCOL` for a
   * response that isn't valid TDS. A `TypeError` or `RangeError` for
   * arguments that can't be right.
   *
   * Parameters arrive in a later version: `params` must be left out or
   * empty.
   *
   * Traced on the `sybase-ase-node:query` diagnostics_channel tracing
   * channel ({@link QueryTraceContext}) while it has subscribers.
   */
  query<R = unknown[]>(
    sql: string,
    params: readonly [] | undefined,
    options: RequestOptions & { readonly rowMode: 'array' },
  ): Promise<QueryResult<R>>;
  query<R = Row>(
    sql: string,
    params?: readonly [],
    options?: RequestOptions,
  ): Promise<QueryResult<R>>;
  query<R>(sql: string, params?: readonly [], options?: RequestOptions): Promise<QueryResult<R>> {
    if (typeof sql !== 'string') return Promise.reject(new TypeError('sql must be a string'));
    if (params !== undefined && !(Array.isArray(params) && params.length === 0)) {
      return Promise.reject(new TypeError('query parameters are not supported yet'));
    }
    let rowMode: RequestOptions['rowMode'];
    let types: TypeMapping;
    try {
      rowMode = options?.rowMode === undefined ? undefined : checkRowMode(options.rowMode);
      types = resolveTypeMapping(options?.types, this.session.config.types);
    } catch (error) {
      return Promise.reject(error);
    }
    const run = (): Promise<QueryResult<R>> => this.session.query<R>(sql, rowMode, types);
    if (!queryChannel.hasSubscribers) return run();
    const { session } = this;
    const { host, port, user } = session.config;
    const context: QueryTraceContext = {
      sql,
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
