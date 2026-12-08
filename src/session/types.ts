// What a session is configured with, and what its requests are made of:
// the plain data that src/session/session.ts and the layers above share.

import type { ConnectionOptions } from 'node:tls';
import type { CodecHook } from '../charset/index.ts';
import type { DebugHook } from '../diagnostics.ts';
import type { ByteOrder } from '../protocol/bytes/byte-reader.ts';
import type { ParamFormat } from '../protocol/tokens/paramfmt.ts';
import type { ErrorMode, RowMode } from '../result.ts';
import type { SocketFactory } from '../transport/socket.ts';
import type { ColumnMetadata } from '../types/column-metadata.ts';
import type { ParamInput } from '../types/param-encoder.ts';
import type { TypeMapping } from '../types/type-options.ts';
import type { ProcedureParam } from './procedure.ts';
import type { IsolationLevel } from './transaction.ts';

/** Everything a session needs, defaults applied (see `ConnectOptions` for the meanings). */
export interface SessionConfig {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  /** What to change an expired password to (01 §7.4); `undefined` fails such a login with 4022. */
  readonly newPassword: string | undefined;
  readonly passwordEncryption: PasswordEncryption;
  readonly database: string | undefined;
  readonly appName: string;
  readonly hostName: string;
  readonly hostProcess: string;
  readonly language: string;
  /** The client charset to ask for, its ASE name in lowercase. */
  readonly charset: string;
  /** Codecs for charsets, asked before the driver's own. */
  readonly codec: CodecHook | undefined;
  readonly packetSize: number;
  readonly textSize: number;
  readonly quotedIdentifier: boolean;
  readonly chained: boolean;
  readonly ansiNull: boolean;
  /** `set transaction isolation level`, in the setup batch; what the transaction helpers go back to. */
  readonly isolationLevel: IsolationLevel;
  readonly init: string | undefined;
  readonly rowMode: RowMode;
  /** What values decode to, unless a request says otherwise. */
  readonly types: TypeMapping;
  /** 0 for none. */
  readonly connectTimeoutMs: number;
  /** For each request, from its send to the end of its response, unless it says otherwise. 0 for none. */
  readonly requestTimeoutMs: number;
  /** For the server to acknowledge a cancel, before the connection is closed. 0 for none. */
  readonly cancelTimeoutMs: number;
  /** TCP keepalive probes after this long idle; `undefined` for none. */
  readonly keepAliveDelayMs: number | undefined;
  /** Ask the server to pad nullable char(n) (response capability 34), and pad nullable binary(n). */
  readonly padFixedLength: boolean;
  readonly signal: AbortSignal | undefined;
  readonly socket: SocketFactory | undefined;
  /** TLS over the stream, from its first byte, with these options; `undefined` for none. */
  readonly tls: ConnectionOptions | undefined;
  /** Little-endian outside tests (D2); big-endian replays jConnect's captures. */
  readonly byteOrder: ByteOrder;
  readonly debug: DebugHook | undefined;
}

/**
 * `require`: encrypt the password or fail; `prefer`: encrypt it, or send
 * it in clear on a second connection when the server offers only a scheme
 * older than ENCRYPT3; `disable`: send it in clear (01 §7, D15).
 */
export type PasswordEncryption = 'require' | 'prefer' | 'disable';

export interface ServerInfo {
  /** The server program, from LOGINACK: `ASE`. */
  readonly name: string;
  /** Its version, dotted: `16.0.3.2` for ASE 16.0 SP03 PL02. */
  readonly version: string;
  /** The TDS version the server speaks: `5.0.0.0`. */
  readonly tdsVersion: string;
}

/**
 * `loggingIn` until the login and setup are done; then `ready`, `busy`
 * while a request runs, and `cancelling` from the attention that cancels
 * one until the connection is back in step; `closing` during the logout.
 */
export type SessionState = 'loggingIn' | 'ready' | 'busy' | 'cancelling' | 'closing' | 'closed';

/** How to read a request's results. */
export interface ResultOptions {
  /** Default: the config's. */
  readonly rowMode?: RowMode | undefined;
  /** What values decode to, and which fields of a Date parameter are its time. Default: the config's. */
  readonly types?: TypeMapping | undefined;
  /** Default: `throw`. */
  readonly errors?: ErrorMode | undefined;
  /** Events waiting for the application before reading pauses. Default: 1000. */
  readonly highWaterMark?: number | undefined;
  /** Cancels the request when it aborts: never sent if it is still queued. */
  readonly signal?: AbortSignal | undefined;
  /**
   * Time allowed from the send to the end of the response, not counting
   * time reading is paused for the execution (D51); 0 for none. Default: the config's.
   */
  readonly timeoutMs?: number | undefined;
  /**
   * Called when the request's turn comes, before anything is sent: what
   * it throws fails the request, unsent (a request of a transaction the
   * server has rolled back, D45).
   */
  readonly check?: (() => void) | undefined;
}

/** How to bound a request that returns nothing. */
export type WaitOptions = Pick<ResultOptions, 'signal' | 'timeoutMs' | 'check'>;

/** A SQL request: its text and parameters, and how to read its results. */
export interface SqlRequest extends ResultOptions {
  /** The text as sent: placeholders already rewritten to the parameters' names (`@p1`). */
  readonly sql: string;
  /** Named as in `sql`, each referenced there (03 §2.2). None: a plain LANGUAGE request. */
  readonly params?: readonly ParamInput[] | undefined;
}

/** A procedure call: the procedure, its parameters, and how to read its results. */
export interface ProcedureRequest extends ResultOptions {
  /** As `exec` takes it: `p`, `owner.p`, `db.owner.p`, `db..p`. */
  readonly procedure: string;
  /** Named (`@a`) or positional (empty names), in the order to send them. */
  readonly params?: readonly ProcedureParam[] | undefined;
  /** Compile a new plan for this call (03 §3.1). */
  readonly recompile?: boolean | undefined;
}

/** A statement to prepare (03 §4). */
export interface PrepareRequest extends WaitOptions {
  /** The statement, its parameters `?` placeholders: what follows `create proc <id> as `. */
  readonly sql: string;
}

/** A statement the server has prepared. */
export interface Prepared {
  /** Its id on this session. */
  readonly id: string;
  /** Its parameters' formats, as the server inferred them (03 §4.2). */
  readonly params: readonly ParamFormat[];
  /** The columns of the first result set it returns, as the prepare described them; empty for none. */
  readonly columns: readonly ColumnMetadata[];
}

/** An execution of a prepared statement. */
export interface PreparedExecRequest extends ResultOptions {
  readonly id: string;
  /** In the order of the statement's `?`s; their names are ignored (sent empty). */
  readonly params: readonly ParamInput[];
}

/** A batch: one statement, run once per row of parameters (`executeMany()`). */
export interface BatchRequest extends ResultOptions {
  /** The text as sent: placeholders already rewritten to the parameters' names (`@p1`). */
  readonly sql: string;
  /** Each row's parameters: the same names, in the same order, in every row. At least one. */
  readonly rows: readonly (readonly ParamInput[])[];
}
