// The public connection (docs/research/ecosystem.md §4.3): `connect()` and
// the `Connection` it resolves with. A thin face over the session; queries
// arrive in M3.

import { EventEmitter } from 'node:events';
import { type ConnectOptions, resolveConfig } from './config.ts';
import { AseError, isAseError } from './errors.ts';
import type { Capabilities } from './protocol/capabilities.ts';
import { openSession, type ServerInfo, type Session } from './session/session.ts';

export interface ConnectionEvents {
  /**
   * The connection closed. `error` says why when it wasn't `close()` or a
   * `destroy()` without reason: the server dropped it (`ECLOSED`), the
   * socket failed (`ESOCKET`), or the server sent something that isn't TDS
   * (`EPROTOCOL`).
   */
  close: [error?: AseError];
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
   * The session charset's ASE name: `utf8` unless the server refused it
   * or `set char_convert` changed it.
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
