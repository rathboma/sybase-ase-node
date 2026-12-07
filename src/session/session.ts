// The session layer (ARCHITECTURE "Session layer"): logs in, keeps the
// state the server reports (database, charset, packet size, spid), runs one
// request at a time, and logs out. It works on tokens; the transport moves
// the bytes.

import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { ConnectionOptions } from 'node:tls';
import type { Charset, CodecHook } from '../charset/index.ts';
import { type DebugHook, emitDebug, type SkippedDebugToken } from '../diagnostics.ts';
import { AseError, ServerError, type ServerMessage } from '../errors.ts';
import type { ByteOrder } from '../protocol/bytes/byte-reader.ts';
import { type Capabilities, RequestCapability } from '../protocol/capabilities.ts';
import { encodeLoginMessage, passwordBytes } from '../protocol/login/login-record.ts';
import {
  encodePasswordReply,
  encryptWithNonce,
  readKeyOffer,
  SYMMETRIC_KEY_LENGTH,
} from '../protocol/login/password-encryption.ts';
import {
  DEFAULT_PACKET_SIZE,
  HEADER_LENGTH,
  MAX_PACKET_LENGTH,
  PacketStatus,
  PacketType,
} from '../protocol/packet.ts';
import type { Packet } from '../protocol/packet-reader.ts';
import {
  encodeDynamicDealloc,
  encodeDynamicExec,
  encodeDynamicPrepare,
  encodeExecFormat,
} from '../protocol/requests/dynamic.ts';
import {
  encodeLanguage,
  encodeLanguageBatch,
  encodeLanguageWithParams,
} from '../protocol/requests/language.ts';
import { encodeLogout } from '../protocol/requests/logout.ts';
import { encodeOptionList } from '../protocol/requests/optioncmd.ts';
import { encodeRpc } from '../protocol/requests/rpc.ts';
import { TOKEN_DECODERS, type Token } from '../protocol/tokens/decoders.ts';
import {
  DoneStatus,
  type DoneToken,
  hasError,
  hasMore,
  inTransaction,
  isAttentionAck,
  TranState,
} from '../protocol/tokens/done.ts';
import { type EnvChangeToken, EnvChangeType } from '../protocol/tokens/envchange.ts';
import { TokenCode } from '../protocol/tokens/index.ts';
import { MsgId } from '../protocol/tokens/msg.ts';
import { SessionOption } from '../protocol/tokens/optioncmd.ts';
import type { ParamFormat } from '../protocol/tokens/paramfmt.ts';
import type { RowToken } from '../protocol/tokens/row.ts';
import { createParseContext, TokenStreamParser } from '../protocol/tokens/token-stream-parser.ts';
import type {
  BatchResult,
  ErrorMode,
  ProcedureResult,
  QueryResult,
  Row,
  RowMode,
} from '../result.ts';
import { quoteIdentifier } from '../sql/identifier.ts';
import { openStream, type SocketFactory } from '../transport/socket.ts';
import { Transport } from '../transport/transport.ts';
import type { ColumnMetadata } from '../types/column-metadata.ts';
import { encodeParamRows } from '../types/param-batch.ts';
import {
  type EncodedParam,
  encodeParams,
  type ParamContext,
  type ParamInput,
} from '../types/param-encoder.ts';
import { DEFAULT_TYPE_MAPPING, type TypeMapping } from '../types/type-options.ts';
import { BatchTracker } from './batch.ts';
import { type CharsetResolver, charsetResolver } from './charsets.ts';
import { Deadline } from './deadline.ts';
import { DEFAULT_HIGH_WATER_MARK, ExecutionStream } from './execution.ts';
import { interpretLoginResponse, type LoginNegotiation, loginScriptFailure } from './login.ts';
import { isDone, isErrorMessage, serverMessage, serverMessages } from './messages.ts';
import { outputParams, type ProcedureParam } from './procedure.ts';
import type { OutputParam } from './response.ts';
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
  readonly signal: AbortSignal | undefined;
  readonly socket: SocketFactory | undefined;
  /** TLS over the stream, from its first byte, with these options; `undefined` for none. */
  readonly tls: ConnectionOptions | undefined;
  /** Little-endian outside tests (D2); big-endian replays jConnect's captures. */
  readonly byteOrder: ByteOrder;
  readonly debug: DebugHook | undefined;
}

/**
 * `auto`: encrypt the password, or send it in clear on a second connection
 * when the server offers only a scheme older than ENCRYPT3; `require`:
 * encrypt or fail; `disable`: send it in clear (01 §7, D15).
 */
export type PasswordEncryption = 'auto' | 'require' | 'disable';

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

/** What the session knows of a statement it prepared. */
interface StatementState {
  /**
   * The PARAMFMT the last execution sent, once it went through without
   * an error: the server's for the statement, which the next execution
   * may then leave out (03 §4.1).
   */
  lastFormat: Buffer | undefined;
}

/**
 * Statement ids: this, then a number never used before on the session,
 * so an id is never reused even when a statement's fate is unknown.
 */
const STATEMENT_PREFIX = 'ase_node_s';

/** "Prepared statement ... does not exist" (LIVE). */
const NO_SUCH_STATEMENT = 590;

/** What parameters are encoded for (src/types/param-encoder.ts). */
type ParamKind = 'language' | 'rpc' | 'dynamic';

/** What {@link Session.stream} does besides streaming a response. */
interface StreamHooks<R> {
  /** Makes the result `collect()` resolves with (a procedure's output parameters). */
  readonly finish?:
    | ((result: QueryResult<R>, outputs: readonly OutputParam[]) => QueryResult<R>)
    | undefined;
  /** Hears each token of the response before the execution does. */
  readonly observe?: ((token: Token) => void) | undefined;
  /**
   * Hears once that the connection is done with the request: with
   * `undefined` when its response was read to the end, else what failed
   * it (never sent, cancelled, the connection lost).
   */
  readonly settled?: ((error: unknown) => void) | undefined;
  /** Sends a batch's messages ({@link executeMany}). */
  readonly batch?: BatchHooks | undefined;
}

/** A batch: one statement, run once per row of parameters (`executeMany()`). */
export interface BatchRequest extends ResultOptions {
  /** The text as sent: placeholders already rewritten to the parameters' names (`@p1`). */
  readonly sql: string;
  /** Each row's parameters: the same names, in the same order, in every row. At least one. */
  readonly rows: readonly (readonly ParamInput[])[];
}

/** How {@link Session.stream} sends a batch's messages. */
interface BatchHooks {
  /** Sees each token of the responses, before the execution. */
  observe(token: Token): void;
  /** Before message `index` is sent: false sends no more. */
  proceed(index: number): boolean;
}

/** What {@link Session.runSql} produced, for tests: the response's tokens and messages. */
export interface SqlResponse {
  readonly tokens: readonly Token[];
  readonly messages: readonly ServerMessage[];
}

/**
 * How long `close()` waits for the server to answer the logout. A link that
 * died silently never does; the server ends the session on the disconnect
 * anyway, rolling back what was open, so nothing is lost by not waiting.
 */
const LOGOUT_TIMEOUT_MS = 2000;

/** How long `close()` waits for the server to close the connection after the logout's DONE. */
const LOGOUT_GRACE_MS = 1000;

/**
 * SQL that may change the session charset without a correct ENVCHANGE
 * (02 §5.1): after it, the session asks the server what the charset is.
 */
// Comments may sit between `set` and `char_convert`; a match too many only
// costs a round trip, as the check opens no transaction.
const CHAR_CONVERT = /\bset(?:\s|\/\*[\s\S]*?\*\/|--[^\n]*\n)+char_convert\b/i;

/**
 * What {@link Session.syncCharset} prints before `@@client_csname`: other
 * informational messages have number 0 too (`set statistics time on`'s
 * "Adaptive Server cpu time: 0 ms.", LIVE), so the answer is the one that
 * starts with this.
 */
const CSNAME_MARKER = 'sybase_ase_node_csname:';

/**
 * Opens a session: the stream, the login with the password encrypted
 * unless `passwordEncryption` is `disable` (and a second stream and login,
 * the password in clear, for a server too old to encrypt it under `auto`),
 * then the setup batch (`set textsize` and the session options, `use` for
 * `config.database`) and `config.init`. The connect timeout and `config.signal` cover all of it;
 * they reject with `ETIMEOUT` and `ECANCEL`. A refused login rejects with
 * `ELOGIN`, a failed setup with the server's error. A client charset with
 * no codec rejects with `ECHARSET` before anything is sent, and so does a
 * server charset with none once the server falls back to it. Whatever
 * fails, the stream is closed.
 */
export async function openSession(config: SessionConfig): Promise<Session> {
  const { host, port, connectTimeoutMs, signal, passwordEncryption } = config;
  // Before any traffic: a client charset with no codec is `ECHARSET`.
  const charsets = charsetResolver(config.codec);
  const clientCharset = charsets(config.charset);
  const loginMessage = (encryptPassword: boolean): Buffer =>
    encodeLoginMessage({
      user: config.user,
      password: config.password,
      encryptPassword,
      appName: config.appName,
      hostName: config.hostName,
      hostProcess: config.hostProcess,
      language: config.language,
      charset: clientCharset,
      packetSize: config.packetSize,
      byteOrder: config.byteOrder,
    });
  // First, so a user name or password that can't be sent fails before
  // any traffic; an encrypted password is only encoded once the server
  // offers its key.
  const encrypt = passwordEncryption !== 'disable';
  const login = loginMessage(encrypt);
  passwordBytes(config.password, clientCharset);
  if (config.newPassword !== undefined) passwordBytes(config.newPassword, clientCharset);

  const controller = new AbortController();
  const aborted = controller.signal;
  let session: Session | undefined;
  const onSignal = (): void =>
    controller.abort(new AseError('ECANCEL', 'the connect was aborted', { cause: signal?.reason }));
  const onAbort = (): void => session?.destroy(aborted.reason as AseError);
  aborted.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onSignal();
  else signal?.addEventListener('abort', onSignal, { once: true });
  const timer =
    connectTimeoutMs > 0
      ? setTimeout(() => {
          const took = `connecting to ${host}:${port} took over ${connectTimeoutMs} ms`;
          controller.abort(new AseError('ETIMEOUT', took));
        }, connectTimeoutMs)
      : undefined;

  const start = async (message: Buffer, encrypted: boolean): Promise<[Session, LoginResult]> => {
    const stream = await openStream(
      { host, port, signal: aborted },
      config.socket,
      config.keepAliveDelayMs,
      config.tls,
    );
    const started = new Session(stream, config, charsets);
    session = started;
    aborted.throwIfAborted();
    return [started, await started.login(message, encrypted)];
  };

  try {
    let [opened, result] = await start(login, encrypt);
    if (result === 'retryInClear') {
      // An old server: start again, the password in clear (`auto` only).
      opened.destroy();
      [opened] = await start(loginMessage(false), false);
    }
    const changed = await opened.renewExpiredPassword(config.newPassword);
    try {
      await opened.setup();
    } catch (error) {
      const failure = opened.loginScriptFailure ?? error;
      throw changed ? afterPasswordChange(failure) : failure;
    }
    return opened;
  } catch (error) {
    session?.destroy();
    // A failed login script's message (01 §6.4) may have come before the
    // request that then failed: it says why.
    throw aborted.aborted ? aborted.reason : (session?.loginScriptFailure ?? error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onSignal);
    aborted.removeEventListener('abort', onAbort);
  }
}

/**
 * `error`, a failure after the expired password was changed, saying so:
 * the caller's next connect must use the new password. A new error with
 * the same code and fields, `cause: error`, as `error` may be shared.
 */
function afterPasswordChange(error: unknown): unknown {
  if (!(error instanceof AseError)) return error;
  const message = `${error.message} (the expired password was changed to newPassword before this)`;
  if (error instanceof ServerError) {
    const { number, severity, state, procedure, line, server, sqlState, messages } = error;
    return new ServerError(
      {
        number,
        severity,
        state,
        line,
        message,
        ...(procedure !== undefined && { procedure }),
        ...(server !== undefined && { server }),
        ...(sqlState !== undefined && { sqlState }),
      },
      { code: error.code, messages, cause: error },
    );
  }
  return new AseError(error.code, message, { cause: error });
}

/**
 * How a login went, when it didn't throw: `done`, or `retryInClear` when
 * the server offers only an old encryption scheme and `passwordEncryption`
 * is `auto`, so a new connection should send the password in clear.
 */
export type LoginResult = 'done' | 'retryInClear';

/** The request in flight: where its tokens go, and how it ends. */
interface PendingResponse {
  readonly onToken: (token: Token) => void;
  /** The last token so far, which must end the response (03 §5.6). */
  last: Token | undefined;
  /** The last bytes of the message being read, as many as a DONE token has: where a cancel's acknowledgement is. */
  tail: Buffer;
  readonly resolve: () => void;
  readonly reject: (error: AseError) => void;
  /** The streamed request it is, if any: only it may pause reading, and be cancelled. */
  readonly turn: Turn | undefined;
  /** A transaction was open when the request was sent. */
  readonly inTransaction: boolean;
  /** The cancel under way, once an attention has been sent for it. */
  attention: Attention | undefined;
  /**
   * While the session opens, the messages of the message being read: one
   * that ends without a final DONE may be a failed login script's (01
   * §6.4). `undefined` once the session is open.
   */
  messages: ServerMessage[] | undefined;
  /**
   * No request asked for it: a message the server sent while the session
   * opened and no request was in flight. Only a failed login script's may
   * come so (01 §6.4); it fails the session at its end either way.
   */
  readonly unasked: boolean;
}

/** A streamed request's place in the queue. */
interface Turn {
  /** Its message has been sent (or was about to be, when encoding it failed). */
  started: boolean;
  /** Cancelled, with what it then fails with: not to be sent if it hasn't been. */
  cancelled: AseError | undefined;
  /** Settles once the connection is done with it. */
  readonly over: PromiseWithResolvers<void>;
  /** Cancels its execution with `reason`; resolves once the connection is done with it. */
  readonly cancel: (reason: AseError) => Promise<void>;
  /** Reading its response is paused until its reader takes more. */
  paused: boolean;
  /** No reader has taken its execution yet (D50). */
  readonly unread: () => boolean;
}

/**
 * A cancel on the wire (03 §8): the attention has been sent, and the
 * response is read and dropped up to the server's acknowledgement; then
 * probes go out until one is answered, which puts the connection back in
 * step whatever the server made of the attention (03 §8.4).
 */
interface Attention {
  /** What the request fails with once the cancel is over. */
  readonly reason: AseError;
  /** Closes the connection if the cancel takes too long. */
  readonly timer: NodeJS.Timeout | undefined;
  /** The acknowledgement is in: a DONE with ATTN, or a packet with ATTNACK. */
  acked: boolean;
  /** The DONE that acknowledged, which says what became of the transaction (03 §8.3). */
  ack: DoneToken | undefined;
  /**
   * Why the message being read can't be parsed, once it can't: the rest
   * of it is only looked at for the acknowledgement at its end (03 §8.1).
   */
  unreadable: unknown;
  /** The probes sent since, by their numbers: each one's answer names it. */
  readonly probes: number[];
  /** The probe the message being read answers, if it answers one. */
  answer: number | undefined;
  /** Once a probe has been answered: the answers still due to the probes sent after it. */
  remaining: number | undefined;
}

/**
 * The most probes one cancel sends before the connection is given up:
 * the servers needed three at most (03 §8.4).
 */
const MAX_SYNC_PROBES = 6;

/**
 * A probe is `select @sybase_ase_node_sync_<n>`: a variable never
 * declared, so the server answers with error 137 naming it and runs
 * nothing. It does so whatever the session's state (`set noexec on`,
 * chained mode, a transaction, which stays as it was), which no
 * statement that has to run can promise (LIVE, 03 §8.4).
 */
const SYNC_VARIABLE = '@sybase_ase_node_sync_';
const UNDECLARED_VARIABLE = 137;
/** EED: the password has expired, but the login is allowed, to change it (01 §7.4). */
const PASSWORD_EXPIRED = 4022;
const SYNC_ANSWER = new RegExp(`${SYNC_VARIABLE}(\\d+)`);

export class Session {
  /**
   * Hears once that the session closed: `error` says why when something
   * failed, and is `undefined` after `close()` or a `destroy()` without
   * reason.
   */
  onClose: ((error: AseError | undefined) => void) | undefined;
  /**
   * Hears the messages of the requests the driver makes on its own once
   * connected (the logout, and the session-state requests of later
   * milestones), which no caller sees otherwise.
   */
  onMessage: ((message: ServerMessage) => void) | undefined;

  readonly config: SessionConfig;
  private readonly transport: Transport;
  private readonly parser: TokenStreamParser<Token>;
  private currentState: SessionState = 'loggingIn';
  private pending: PendingResponse | undefined;
  /** The streamed request whose turn it is, from its send until the connection is done with it. */
  private current: Turn | undefined;
  /** Requests run one after another (Rule 2): each waits for this. */
  private tail: Promise<unknown> = Promise.resolve();
  private closing: Promise<void> | undefined;
  /** Set by {@link abandonUnread}: what an execution that would pause fails with. */
  private unreadReason: AseError | undefined;
  private readonly closed = Promise.withResolvers<void>();
  /** Why the session closed, once it has: `undefined` after `close()` or a `destroy()` without reason. */
  private closeReason: AseError | undefined;
  /** The messages of the login, the setup batch and `init`, in the order they came. */
  private readonly startup: ServerMessage[] = [];
  /** The session is still logging in or setting up: messages go to {@link startup}, not {@link onMessage}. */
  private starting = true;
  /** The messages of a failed login script's message (EED 1638, 01 §6.4), once one has come. */
  private scriptFailed: ServerMessage[] | undefined;
  /** The login said the password has expired (EED 4022): the server runs nothing but a password change. */
  private expired: ServerMessage | undefined;

  private info: ServerInfo = { name: '', version: '', tdsVersion: '' };
  private sessionSpid = 0;
  private currentDatabase = '';
  private transactionOpen = false;
  /** Codecs by ASE name, resolved once each. */
  private readonly charsets: CharsetResolver;
  /**
   * The codec for {@link serverCharset}, resolved the first time a
   * parameter needs it: `null` until then, `undefined` when there's none.
   */
  private serverCodec: Charset | undefined | null = null;
  /** The charset the login asked for, which the password is in (D24). */
  private readonly clientCharset: Charset;
  /** The charset text is in: the client charset unless the server says otherwise. */
  private currentCharset: Charset;
  /** The login is done: a CHARSET ENVCHANGE from now on is a `set char_convert`. */
  private loggedIn = false;
  /**
   * The server's own charset, which text is in while conversion is off:
   * the old value of the login's CHARSET ENVCHANGE (02 §5.1).
   */
  private serverCharset: string | undefined;
  /** The charset converted to before `set char_convert off`, which `on` goes back to. */
  private convertedCharset: string | undefined;
  /** A CHARSET ENVCHANGE came in the response being read, after login. */
  private charsetChanged = false;
  private currentPacketSize = DEFAULT_PACKET_SIZE;
  /** From an ENVCHANGE, to apply once its message has been read (01 §3). */
  private newPacketSize: number | undefined;
  private granted: Capabilities = { request: new Set(), response: new Set() };
  /** The probes sent after cancels so far: the next one's number is one more. */
  private syncProbes = 0;
  /** The statements prepared on this session and not deallocated, by id. */
  private readonly statements = new Map<string, StatementState>();
  /** The statements prepared so far: the next one's id has one more. */
  private statementCount = 0;

  /**
   * Takes over `stream`. Use {@link openSession}, which also logs in.
   * Throws `ECHARSET` when `config.charset` has no codec.
   */
  constructor(
    stream: Duplex,
    config: SessionConfig,
    charsets: CharsetResolver = charsetResolver(config.codec),
  ) {
    // Kept by openSession only for the change: no reason to hold on to it.
    this.config = config.newPassword === undefined ? config : { ...config, newPassword: undefined };
    this.charsets = charsets;
    this.clientCharset = charsets(config.charset);
    this.currentCharset = this.clientCharset;
    const { debug } = config;
    this.parser = new TokenStreamParser({
      decoders: TOKEN_DECODERS,
      context: { ...createParseContext(config.byteOrder), decodeText: this.currentCharset.decode },
      ...(debug !== undefined && {
        onSkip: ({ name, code, length }) => {
          const token: SkippedDebugToken = { type: name, skipped: true, code, length };
          emitDebug(debug, { kind: 'token', token });
        },
      }),
    });
    this.transport = new Transport(
      stream,
      {
        packet: (packet) => this.onPacket(packet),
        closed: (error) => this.onTransportClosed(error),
      },
      debug,
    );
  }

  get state(): SessionState {
    return this.currentState;
  }

  get serverInfo(): ServerInfo {
    return this.info;
  }

  /** The server process id of this session. */
  get spid(): number {
    return this.sessionSpid;
  }

  /** The current database, as the server last reported it (ENVCHANGE). */
  get database(): string {
    return this.currentDatabase;
  }

  /** A transaction was open at the end of the last response (`DONE_INXACT`, 03 §5.5). */
  get inTransaction(): boolean {
    return this.transactionOpen;
  }

  /**
   * The session charset's ASE name: the client charset asked for (`utf8`
   * unless `config.charset` says otherwise), or the server's when it
   * refused that or `set char_convert` changed it.
   */
  get charset(): string {
    return this.currentCharset.name;
  }

  /** The packet size the server confirmed: what we send and receive. */
  get packetSize(): number {
    return this.currentPacketSize;
  }

  /** What the server granted of the capabilities we asked for. */
  get serverCapabilities(): Capabilities {
    return this.granted;
  }

  /**
   * The messages the server sent while the session opened, in order: the
   * login's (both responses when the password was encrypted), the setup
   * batch's and `init`'s. Informational ones included (5701, 5703, 5704),
   * and the warnings no request would show: 4023 (the password expires
   * soon), 4017 (the language asked for is unknown, the default is used).
   */
  get loginMessages(): readonly ServerMessage[] {
    return this.startup;
  }

  /**
   * The `ELOGIN` a failed login script closed the session with (01 §6.4),
   * all the messages of the login so far attached; `undefined` if none
   * failed. It can come before the login response has been taken in, so
   * the error the session closed with may lack the login's messages.
   */
  get loginScriptFailure(): ServerError | undefined {
    const failed = this.scriptFailed;
    return failed === undefined ? undefined : loginScriptFailure(failed, this.startup);
  }

  /** A message of the driver's own request: kept while opening, then passed to {@link onMessage}. */
  private hear(message: ServerMessage): void {
    if (this.starting) this.startup.push(message);
    else this.onMessage?.(message);
  }

  /**
   * Sends the login message and reads the answer (01 §6). When the server
   * negotiates, answers its key offer with the encrypted password and reads
   * the answer to that (01 §7.2). On success adopts the server's packet
   * size and records what LOGINACK, CAPABILITY and DONE say; otherwise
   * throws the refusal. `encrypted` says the message asked to encrypt the
   * password.
   */
  async login(message: Buffer, encrypted: boolean): Promise<LoginResult> {
    let outcome = interpretLoginResponse(await this.exchange(PacketType.LOGIN, message));
    if (outcome.kind === 'negotiate') {
      this.startup.push(...outcome.messages);
      const { msgId } = outcome;
      if (!encrypted) {
        throw new AseError(
          'ELOGIN',
          `the server wants to negotiate the login (MSG ${msgId ?? 'missing'}) though the password was sent in clear`,
        );
      }
      const old = msgId === MsgId.SEC_ENCRYPT || msgId === MsgId.SEC_ENCRYPT2;
      if (old && this.config.passwordEncryption === 'auto') return 'retryInClear';
      const reply = this.passwordReply(outcome);
      outcome = interpretLoginResponse(await this.exchange(PacketType.NORMAL, reply));
      if (outcome.kind === 'negotiate') {
        throw new AseError('EPROTOCOL', 'the server negotiated the login a second time');
      }
    }
    if (outcome.kind === 'failure') throw outcome.error;
    this.startup.push(...outcome.messages);
    this.expired = outcome.messages.find((m) => m.number === PASSWORD_EXPIRED);
    const { ack, capabilities, spid } = outcome;
    this.info = { name: ack.programName, version: ack.programVersion, tdsVersion: ack.tdsVersion };
    this.sessionSpid = spid;
    this.granted = capabilities;
    this.adoptPacketSize();
    this.loggedIn = true;
    return 'done';
  }

  /**
   * After a login whose password has expired (EED 4022, 01 §7.4): the
   * server accepted it, but refuses everything except a password change
   * (7742). Changes it to `newPassword` with `sp_password` and resolves
   * `true`, or without one throws `ELOGIN` standing for the 4022, the
   * login's messages attached, so a caller can ask for a new password.
   * Resolves `false` after any other login.
   *
   * A non-ASCII new password is refused (`ECHARSET`) when the session
   * charset isn't the server's and the server's isn't utf8: ASE would
   * store it converted, then compare the next login's bytes unconverted,
   * so the same options couldn't log in with it (01 §7.1, LIVE).
   */
  async renewExpiredPassword(newPassword: string | undefined): Promise<boolean> {
    const expired = this.expired;
    if (expired === undefined) return false;
    if (newPassword === undefined) {
      throw new ServerError(expired, { code: 'ELOGIN', messages: [...this.startup] });
    }
    const { password } = this.config;
    const charset = this.currentCharset.name;
    const server = this.serverCharset;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the ASCII range
    const ascii = /^[\x00-\x7f]*$/.test(newPassword);
    if (!ascii && server !== undefined && server !== charset && server !== 'utf8') {
      throw new AseError(
        'ECHARSET',
        `a non-ASCII newPassword set over a ${charset} session on a server whose charset is ${server} couldn't be logged in with: connect with charset '${server}' to set it`,
      );
    }
    try {
      this.currentCharset.encode(`${password}${newPassword}`);
    } catch {
      // Not the codec's message, which may quote a password.
      throw new AseError(
        'ECHARSET',
        `the passwords can't be sent in the session charset ${charset}`,
      );
    }
    const quote = (text: string): string => `'${text.replaceAll("'", "''")}'`;
    await this.own(`exec sp_password ${quote(password)}, ${quote(newPassword)}`);
    this.expired = undefined;
    return true;
  }

  /**
   * The answer to the server's key offer (01 §7.2): the password's first 30
   * bytes, and for ENCRYPT4 a random session key, each encrypted with the
   * nonce. Sent like the login, in 512-byte packets.
   */
  private passwordReply(negotiation: LoginNegotiation): Buffer {
    const offer = readKeyOffer(negotiation.msgId, negotiation.params);
    const password = encryptWithNonce(
      offer,
      passwordBytes(this.config.password, this.clientCharset),
    );
    const symmetricKey =
      offer.msgId === MsgId.SEC_ENCRYPT4
        ? encryptWithNonce(offer, randomBytes(SYMMETRIC_KEY_LENGTH))
        : undefined;
    return encodePasswordReply({ password, symmetricKey }, this.config.byteOrder);
  }

  /**
   * The setup batch (03 §11.5-11.6, D22): `set textsize`, the session
   * options and isolation level, and `use` for the configured database; then the caller's
   * `init` SQL, as a request of its own. Leaves the session ready.
   */
  async setup(): Promise<void> {
    const { textSize, quotedIdentifier, chained, ansiNull, isolationLevel, database, init } =
      this.config;
    const statements = [
      `set textsize ${textSize}`,
      `set quoted_identifier ${onOff(quotedIdentifier)}`,
      `set chained ${onOff(chained)}`,
      `set ansinull ${onOff(ansiNull)}`,
      `set transaction isolation level ${isolationLevel}`,
    ];
    if (database !== undefined) statements.push(`use ${quoteIdentifier(database)}`);
    await this.own(statements.join('\n'));
    if (init !== undefined) await this.own(init);
    // A message that came behind the last answer, read as it came, may
    // have closed the session: a failed login script's (01 §6.4), say.
    if (this.currentState === 'closed') throw this.closedError();
    this.starting = false;
    if (this.currentState === 'loggingIn') this.setState('ready');
  }

  /**
   * Runs the driver's own SQL (the setup batch, `init`, the password
   * change) as one LANGUAGE request through the request path ({@link
   * stream}), after any request before it. Resolves once the response has
   * been read, or rejects with the error it stands for (a `ServerError`,
   * no `partial`); rows are read and dropped. Its messages go to
   * {@link onMessage}, or to {@link loginMessages} while the session
   * opens, once the response has been read. Values decode by the default mapping, whatever the connection's
   * `types`, and no request timeout applies (the connect timeout covers
   * the setup).
   */
  private async own(sql: string, observe?: (token: Token) => void): Promise<void> {
    const messages: ServerMessage[] = [];
    const execution = this.stream<Row>(
      () => this.encodeRequest({ sql }),
      sql,
      { types: DEFAULT_TYPE_MAPPING, errors: 'throw', timeoutMs: 0 },
      {
        observe: (token) => {
          observe?.(token);
          const message = serverMessage(token);
          if (message !== undefined) messages.push(message);
        },
      },
    );
    try {
      for await (const _ of execution.rows()) {
        // Dropped: only the messages and the outcome matter.
      }
    } catch (error) {
      // A response read to its end, with an error: its messages count.
      // One cut short (the connection lost, a failed login script's
      // message, 01 §6.4) says what happened in its error.
      if (error instanceof ServerError && error.code === 'ESERVER') {
        for (const message of messages) this.hear(message);
      }
      throw error;
    }
    for (const message of messages) this.hear(message);
  }

  /**
   * {@link own}, keeping the response's tokens and messages: for tests,
   * which look at the wire's datatypes and messages.
   */
  async runSql(sql: string): Promise<SqlResponse> {
    const tokens: Token[] = [];
    await this.own(sql, (token) => tokens.push(token));
    return { tokens, messages: serverMessages(tokens) };
  }

  /**
   * Runs `request.sql` as one LANGUAGE request, with its parameters if it
   * has any, after any request before it, and streams its results: the
   * returned execution's events arrive as the packets do. A parameter
   * that can't be sent, or SQL the session charset can't hold, fails the
   * execution before anything is sent (`EPARAM`, `ECHARSET`). Values
   * decode as `types` says. Follows `set char_convert` as every request does, before the execution ends.
   */
  execute<R>(request: SqlRequest): ExecutionStream<R> {
    return this.stream<R>(() => this.encodeRequest(request), request.sql, request);
  }

  /**
   * {@link execute} for SQL that depends on the session's state when the
   * request's turn comes (the transaction helpers' `begin tran` or `save
   * tran`): `build` makes it then, once the responses before it have been
   * read, so `inTransaction` is the server's. What `build` throws fails the
   * request before anything is sent. Not for SQL that may run
   * `set char_convert`, or parameters.
   */
  executeAtTurn<R>(build: () => string, options: ResultOptions = {}): ExecutionStream<R> {
    return this.stream<R>(() => this.encodeRequest({ sql: build() }), undefined, options);
  }

  /**
   * Resolves once the requests made before it are over, whatever became of
   * them: the session's state (`inTransaction`, `database`) is then what
   * the server last said. Sends nothing; never rejects.
   */
  drain(): Promise<void> {
    return this.serialize(() => Promise.resolve());
  }

  /**
   * Calls `request.procedure` with its parameters as one DBRPC request
   * (03 §3), after any request before it, and resolves with its results,
   * return status and output parameters, keyed as the parameters say
   * ({@link outputParams}). Rejects only once the whole response has been
   * read, as {@link query} does: with a `ServerError` carrying the results
   * as `partial`, output parameters included. A parameter or a name that
   * can't be sent rejects before anything is sent (`EPARAM`, `ECHARSET`).
   * A charset changed by the procedure is followed as every request does ({@link perform}).
   */
  callProcedure<R>(request: ProcedureRequest): Promise<ProcedureResult<R>> {
    const { params = [] } = request;
    const finish = (
      result: QueryResult<R>,
      outputs: readonly OutputParam[],
    ): ProcedureResult<R> => ({
      ...result,
      outputParams: outputParams(params, outputs),
    });
    const execution = this.stream<R>(() => this.encodeProcedureCall(request), undefined, request, {
      finish,
    });
    return execution.collect() as Promise<ProcedureResult<R>>;
  }

  /**
   * Prepares `request.sql` (`?` placeholders, in the session charset when
   * its turn comes) as a statement of this session, after any request
   * before it (03 §4): one DYNAMIC PREPARE (DYNAMIC2 when the server
   * granted WIDETABLE) whose text is `create proc <id> as <sql>`, the id
   * new to the session. Resolves with the id, the parameter formats the
   * server inferred, and the columns of the first result set it
   * described. A prepare the server refuses (7332 for a `?` outside a
   * WHERE, SET or VALUES, 208 for a missing table) rejects with its
   * `ServerError` and leaves no statement behind (LIVE). One cut short
   * once sent (a cancel, a timeout) may have left one: it is deallocated
   * in the background, whatever that answers.
   */
  async prepare(request: PrepareRequest): Promise<Prepared> {
    const id = `${STATEMENT_PREFIX}${++this.statementCount}`;
    let params: readonly ParamFormat[] = [];
    let formatSeen = false;
    let sent = false;
    const encode = (): Buffer => {
      const payload = encodeDynamicPrepare(
        id,
        this.currentCharset.encode(request.sql),
        this.config.byteOrder,
        this.wideDynamic(),
      );
      this.statements.set(id, { lastFormat: undefined });
      sent = true;
      return payload;
    };
    const observe = (token: Token): void => {
      // The parameters' format comes before any row format (LIVE).
      if ((token.type === 'PARAMFMT' || token.type === 'PARAMFMT2') && !formatSeen) {
        formatSeen = true;
        params = token.params;
      } else if (token.type === 'ROWFMT' || token.type === 'ROWFMT2') {
        formatSeen = true;
      }
    };
    const execution = this.stream<Row>(
      encode,
      request.sql,
      { ...request, errors: 'throw' },
      { observe },
    );
    try {
      const result = await execution.collect();
      return { id, params, columns: result.resultSets[0]?.columns ?? [] };
    } catch (error) {
      if (sent) {
        if (error instanceof ServerError) {
          // A refused prepare leaves nothing (LIVE: a later EXEC is 590).
          this.statements.delete(id);
        } else if (this.currentState !== 'closed') {
          void this.deallocate(id).catch(noop);
        }
      }
      throw error;
    }
  }

  /**
   * Executes prepared statement `request.id` with `request.params`, in
   * order, after any request before it, and streams its results as
   * {@link execute} does: DYNAMIC EXEC, then PARAMFMT and PARAMS. The
   * values are encoded as a procedure call's (a BLOB with its LOB
   * usertype, LIVE), unnamed (03 §4.3). Where the server granted
   * capability 104 and the statement's last execution, read to its end
   * without an error, sent the very same format, the format is left out
   * (`SUPPRESS_PARAMFMT`), as jConnect does; the server keeps the last
   * format per statement (LIVE). A statement that has been deallocated
   * fails the execution with `ECLOSED`, unsent.
   */
  executePrepared<R>(request: PreparedExecRequest): ExecutionStream<R> {
    const { id, params, types = this.config.types } = request;
    let state: StatementState | undefined;
    let format: Buffer | undefined;
    let failed = false;
    const encode = (): Buffer => {
      state = this.statements.get(id);
      if (state === undefined) {
        throw new AseError('ECLOSED', `the prepared statement ${id} has been deallocated`);
      }
      const charset = this.currentCharset;
      const granted = this.granted.request;
      const encoded = this.encodeParams(params, types, 'dynamic');
      const options = {
        byteOrder: this.config.byteOrder,
        encodeText: charset.encode,
        allowWide: granted.has(RequestCapability.WIDETABLE),
        wide: this.wideDynamic(),
      };
      format = encoded.length === 0 ? undefined : encodeExecFormat(encoded, options);
      const suppress =
        format !== undefined &&
        granted.has(RequestCapability.REQ_DYNAMIC_SUPPRESS_PARAMFMT) &&
        state.lastFormat?.equals(format) === true;
      // Until this execution is known to have gone through, the server's may be another.
      state.lastFormat = undefined;
      return encodeDynamicExec(id, encoded, { ...options, suppressFormat: suppress, format });
    };
    const observe = (token: Token): void => {
      if (isDone(token)) {
        if (hasError(token)) failed = true;
        return;
      }
      const message = serverMessage(token);
      if (message !== undefined && isErrorMessage(message)) failed = true;
    };
    const settled = (error: unknown): void => {
      if (
        error === undefined &&
        !failed &&
        state !== undefined &&
        this.statements.get(id) === state
      ) {
        state.lastFormat = format;
      }
    };
    return this.stream<R>(encode, undefined, request, { observe, settled });
  }

  /**
   * Deallocates prepared statement `id` (DYNAMIC DEALLOC) after any
   * request before it. The session forgets it at its turn; a statement
   * the server doesn't have (590) counts as deallocated. Rejects as
   * {@link ping} does, and with the server's error; then the session
   * keeps it, for {@link deallocateAll}.
   */
  deallocate(id: string, options: WaitOptions = {}): Promise<void> {
    let state: StatementState | undefined;
    const encode = (): Buffer => {
      state = this.statements.get(id);
      this.statements.delete(id);
      return encodeDynamicDealloc(id, this.config.byteOrder, this.wideDynamic());
    };
    return this.stream<never>(encode, undefined, { ...options, errors: 'throw' })
      .collect()
      .then(noop, (error: unknown) => {
        if (error instanceof ServerError && error.number === NO_SUCH_STATEMENT) return;
        if (state !== undefined && this.currentState !== 'closed') this.statements.set(id, state);
        throw error;
      });
  }

  /**
   * Deallocates every statement prepared on this session, one request
   * each, after any request before them: what a pool does before handing
   * the session to someone else. Rejects with the first failure.
   */
  async deallocateAll(): Promise<void> {
    await this.drain();
    for (const id of [...this.statements.keys()]) await this.deallocate(id);
  }

  /** Statement `id` is prepared on this session and hasn't been deallocated, as far as it knows. */
  hasPrepared(id: string): boolean {
    return this.statements.has(id);
  }

  /** The ids of the statements prepared on this session that haven't been deallocated. */
  get preparedStatements(): readonly string[] {
    return [...this.statements.keys()];
  }

  /** DYNAMIC2 where the server granted WIDETABLE, which lets the client send it (01 §5.2). */
  private wideDynamic(): boolean {
    return this.granted.request.has(RequestCapability.WIDETABLE);
  }

  /**
   * Runs `request.sql`, one DML statement, once per row of parameters, as
   * a batched language command (03 §2.4): requests of one packet each (or
   * of one row, when a row needs more), one after the other in the same
   * turn, the next sent only while every row so far ran. Resolves with each row's count and errors ({@link BatchTracker});
   * with `errors: 'throw'`, rejects with a `ServerError` for the first
   * error, its `row` saying which, and the batch's result as `partial`.
   * Every row is encoded, to one format per parameter, before anything is
   * sent: a value that can't be is `EPARAM` (src/types/param-batch.ts),
   * as is a server that didn't grant batched parameters (request
   * capability 99).
   */
  executeMany(request: BatchRequest): Promise<BatchResult> {
    const { rows, errors = 'throw', types = this.config.types } = request;
    const tracker = new BatchTracker();
    let starts: number[] = [];
    const encode = (): Buffer[] => {
      if (!this.granted.request.has(RequestCapability.REQ_LANG_BATCH)) {
        throw new AseError(
          'EPARAM',
          `the server can't run a statement once per row: it didn't grant request capability ${RequestCapability.REQ_LANG_BATCH} (REQ_LANG_BATCH). Run the rows one by one`,
        );
      }
      const { byteOrder } = this.config;
      const charset = this.currentCharset;
      const text = charset.encode(request.sql);
      const encoded = encodeParamRows(rows, this.paramContext(types));
      const options = {
        byteOrder,
        encodeText: charset.encode,
        allowWide: this.granted.request.has(RequestCapability.WIDETABLE),
      };
      // A request fits in one packet, or holds one row (D47, 03 §2.4):
      // ASE 15.7 reads the packets after the one where a row stopped the
      // batch as requests of their own, so row data there could run as SQL.
      const room = this.currentPacketSize - HEADER_LENGTH;
      const header = encodeLanguageBatch(text, encoded.formats, [], options).length;
      const payloads: Buffer[] = [];
      starts = [];
      let first = 0;
      while (first < encoded.rows.length) {
        let end = first + 1;
        let size = header + 1 + (encoded.rows[first] as Buffer).length;
        while (end < encoded.rows.length) {
          size += 1 + (encoded.rows[end] as Buffer).length;
          if (size > room) break;
          end += 1;
        }
        starts.push(first);
        payloads.push(
          encodeLanguageBatch(text, encoded.formats, encoded.rows.slice(first, end), options),
        );
        first = end;
      }
      starts.push(first);
      return payloads;
    };
    const hooks: BatchHooks = {
      observe: (token) => tracker.push(token),
      proceed: (index) => {
        if (tracker.stopped) return false;
        const first = starts[index] as number;
        tracker.startRequest(first, (starts[index + 1] as number) - first);
        return true;
      },
    };
    const execution = this.stream<never>(
      encode,
      request.sql,
      { ...request, errors: 'report' },
      { batch: hooks },
    );
    const resultOf = (collected: QueryResult<never>): BatchResult => ({
      ...collected,
      rowCounts: tracker.rowCounts,
      rowsRun: tracker.rowCounts.length,
      rowErrors: tracker.rowErrors,
    });
    return execution.collect().then(
      (collected) => {
        const result = resultOf(collected);
        const failure = tracker.rowErrors[0];
        if (errors === 'throw' && failure !== undefined) {
          throw new ServerError(failure.error, {
            messages: collected.messages,
            partial: result,
            row: failure.row,
          });
        }
        return result;
      },
      (error: unknown) => {
        // Cut short (a cancel, a timeout, the connection lost): the rows
        // counted so far ran, which the caller needs to know to go on.
        // A new error: `error` may be shared (the session's close reason,
        // the caller's own from destroy()), and isn't ours to change.
        if (
          error instanceof AseError &&
          !(error instanceof ServerError) &&
          error.partial === undefined
        ) {
          // Its cause as query()'s would be (the signal's reason, the socket
          // error), or the error itself when it has none (destroy(mine)).
          throw new AseError(error.code, error.message, {
            cause: error.cause ?? error,
            partial: resultOf({ resultSets: [], rows: [], rowCounts: [], messages: [] }),
          });
        }
        throw error;
      },
    );
  }

  /**
   * A round trip to the server, after any request before it: asks for a
   * session option (OPTIONCMD LIST), which the server answers without
   * parsing or running SQL, whatever the session's state (03 §7.2).
   * Rejects with what closed the connection, or as `options` bound it:
   * `ECANCEL`, `ETIMEOUT`.
   */
  ping(options: WaitOptions = {}): Promise<void> {
    const encode = (): Buffer => encodeOptionList(SessionOption.STAT_TIME, this.config.byteOrder);
    return this.stream<never>(encode, undefined, options).collect().then(noop);
  }

  /**
   * Cancels the streamed request in flight, if there is one: its
   * execution fails with `ECANCEL`. Resolves once the connection is done
   * with it, at once when nothing is in flight; never rejects. Requests
   * still queued are left alone.
   */
  cancel(): Promise<void> {
    const turn = this.current;
    if (turn === undefined) return Promise.resolve();
    return turn.cancel(new AseError('ECANCEL', 'the request was cancelled'));
  }

  /**
   * Queues a request whose response streams into an execution (M6.1).
   * `encode` builds its message when its turn comes; the response's tokens
   * go to the execution as they are decoded, as `options.types` says, and
   * the execution may pause reading meanwhile. It ends once the response
   * has been read (and the charset followed, {@link perform}), or fails
   * with what failed the request.
   *
   * It can be cancelled (M6.2): by the execution, by `options.signal`, and
   * after `options.timeoutMs` from its send, not counting the time reading
   * is paused for the execution (D51). Cancelled before its turn, it
   * is never sent; in flight, an attention stops it ({@link interrupt}),
   * and it fails with the cancel's reason once the connection is back in
   * step.
   *
   * `encode` may build several messages (a batch, {@link executeMany}):
   * they go one after the other in the same turn, each once the response
   * to the one before has been read, while `batch.proceed(index)` says to
   * go on; `batch.observe` sees each token before the execution does. The
   * timeout counts from the first send.
   */
  private stream<R>(
    encode: () => Uint8Array | readonly Uint8Array[],
    sql: string | undefined,
    options: ResultOptions,
    { finish, observe: watch, settled, batch }: StreamHooks<R> = {},
  ): ExecutionStream<R> {
    const {
      rowMode = this.config.rowMode,
      types = this.config.types,
      errors = 'throw',
      highWaterMark = DEFAULT_HIGH_WATER_MARK,
      signal,
      timeoutMs = this.config.requestTimeoutMs,
      check,
    } = options;
    const encodeChecked =
      check === undefined
        ? encode
        : () => {
            check();
            return encode();
          };
    const turn: Turn = {
      started: false,
      cancelled: undefined,
      over: Promise.withResolvers(),
      cancel: (reason) => execution.abort(reason),
      paused: false,
      unread: () => !execution.claimed,
    };
    const inFlight = (): boolean => this.pending !== undefined && this.pending.turn === turn;
    const deadline =
      timeoutMs > 0
        ? new Deadline(timeoutMs, () => {
            const took = `the request took over ${timeoutMs} ms and was cancelled`;
            void execution.abort(new AseError('ETIMEOUT', took));
          })
        : undefined;
    const execution: ExecutionStream<R> = new ExecutionStream<R>(
      { rowMode, highWaterMark, errors, ...(finish !== undefined && { finish }) },
      {
        pause: () => {
          if (!inFlight()) return;
          turn.paused = true;
          this.transport.pause();
          // The server only waits on TCP now: its time is what counts (D51).
          deadline?.pause();
          // Left unread when the connection is closing: nobody will read it
          // now (D50), so cancel it rather than wait. Not from inside the
          // push that paused it. A reader that has it is waited for.
          const reason = this.unreadReason;
          if (reason !== undefined && !execution.claimed) {
            queueMicrotask(() => void execution.abort(reason));
          }
        },
        resume: () => {
          turn.paused = false;
          deadline?.resume();
          if (inFlight()) this.transport.resume();
        },
        cancel: (reason) => {
          turn.cancelled = reason;
          if (!turn.started) return undefined;
          this.interrupt(turn, reason);
          return turn.over.promise;
        },
      },
    );
    this.serialize(async () => {
      if (turn.cancelled !== undefined) return;
      turn.started = true;
      this.current = turn;
      try {
        await this.perform(encodeChecked, sql, async (encoded) => {
          const payloads = encoded instanceof Uint8Array ? [encoded] : encoded;
          const observe = batch?.observe ?? watch;
          const onToken =
            observe === undefined
              ? (token: Token): void => execution.push(token)
              : (token: Token): void => {
                  observe(token);
                  execution.push(token);
                };
          try {
            // A batch's next message goes out with reading as the last one
            // left it: onPacket resumes the transport at a response's end,
            // so a batch read through pauses would need to pause it again
            // here. executeMany collects, so it never pauses (D51).
            for (const [index, payload] of payloads.entries()) {
              // Cancelled since its turn began (by the debug hook on hearing
              // of it, or during the message before): not sent after all.
              if (turn.cancelled !== undefined) throw turn.cancelled;
              if (batch !== undefined && !batch.proceed(index)) break;
              const response = this.send(PacketType.NORMAL, payload, onToken, types, turn);
              deadline?.start();
              await response;
            }
          } finally {
            deadline?.clear();
          }
          return noop;
        });
      } finally {
        this.current = undefined;
      }
    })
      .then(
        () => {
          settled?.(turn.cancelled);
          turn.over.resolve();
          execution.end();
        },
        (error: unknown) => {
          settled?.(error ?? new Error('the request failed'));
          turn.over.resolve();
          execution.fail(error);
        },
      )
      // Settling runs the application's side (a waiting next(), collect()):
      // nothing it throws may become an unhandled rejection.
      .catch((error: unknown) => execution.fail(error));
    // Last: a signal that has already aborted cancels at once.
    if (signal !== undefined) execution.watch(signal);
    return execution;
  }

  /**
   * Cancels `turn`'s request on the wire, if its response is still being
   * read and no cancel is under way (03 §8.2): sends the attention, after
   * which {@link onPacket} drops the response up to the server's
   * acknowledgement and puts the connection back in step; the request then
   * fails with `reason`. A response that has already been read is left
   * alone: an attention with nothing to cancel is acknowledged all the
   * same, which would only have to be read. If the cancel isn't over
   * within `cancelTimeoutMs`, the connection is closed with
   * `ECANCEL_TIMEOUT`.
   */
  private interrupt(turn: Turn, reason: AseError): void {
    const pending = this.pending;
    if (pending === undefined || pending.turn !== turn || pending.attention !== undefined) return;
    if (this.transport.closed) return;
    const { cancelTimeoutMs } = this.config;
    const giveUp = (): void => {
      const late = `the server did not acknowledge the cancel within ${cancelTimeoutMs} ms, so the connection was closed`;
      this.destroy(new AseError('ECANCEL_TIMEOUT', late, { cause: reason }));
    };
    pending.attention = {
      reason,
      timer: cancelTimeoutMs > 0 ? setTimeout(giveUp, cancelTimeoutMs) : undefined,
      acked: false,
      ack: undefined,
      unreadable: undefined,
      probes: [],
      answer: undefined,
      remaining: undefined,
    };
    if (this.currentState === 'busy') this.setState('cancelling');
    this.transport.attention();
    // The acknowledgement comes after whatever the execution left unread.
    this.transport.resume();
  }

  /**
   * The body of a request, run in its turn (Rule 2), the session busy
   * meanwhile. `encode` builds its message then, in the charset the
   * session is in by that time; what can't be sent rejects before anything
   * is. `read` sends the payload, reads the response, and returns how to
   * settle the request. Before settling, after `sql` that has `set
   * char_convert` or a response that changed the charset, asks the server
   * which charset the session is in (02 §5.1); also when the request was
   * cancelled, as it may have run that far.
   */
  private async perform<T, P = Uint8Array>(
    encode: () => P,
    sql: string | undefined,
    read: (payload: P) => Promise<() => T>,
  ): Promise<T> {
    // A request queued behind the close: it fails as never sent, whatever its values.
    if (this.state === 'closed') throw this.closedError();
    const busy = this.currentState === 'ready';
    if (busy) this.setState('busy');
    try {
      const payload = encode();
      let settle: () => T;
      try {
        settle = await read(payload);
      } finally {
        // Also for a request that was cancelled: what it ran before that stays done.
        const follow = this.charsetChanged || (sql !== undefined && CHAR_CONVERT.test(sql));
        if (follow && this.currentState !== 'closed') await this.syncCharset();
      }
      return settle();
    } finally {
      if (busy && this.currentState === 'busy') this.setState('ready');
    }
  }

  /**
   * The message for a SQL request (03 §2.1-2.2): LANGUAGE, and with
   * parameters PARAMFMT (PARAMFMT2 when only it can describe them, if
   * the server granted WIDETABLE) and PARAMS. The text and names are in
   * the session charset; each value is encoded as the server can read it,
   * knowing its charset and capabilities (src/types/param-encoder.ts).
   */
  private encodeRequest({ sql, params, types = this.config.types }: SqlRequest): Buffer {
    const { byteOrder } = this.config;
    const charset = this.currentCharset;
    const text = charset.encode(sql);
    if (params === undefined || params.length === 0) return encodeLanguage(text, byteOrder);
    return encodeLanguageWithParams(text, this.encodeParams(params, types), {
      byteOrder,
      encodeText: charset.encode,
      allowWide: this.granted.request.has(RequestCapability.WIDETABLE),
    });
  }

  /**
   * The message for a procedure call (03 §3.1-3.2): DBRPC (DBRPC2 for a
   * name over 255 bytes, if the server granted it), and with parameters
   * PARAMFMT (or PARAMFMT2) and PARAMS. The name is in the session charset.
   */
  private encodeProcedureCall({
    procedure,
    params = [],
    recompile,
    types = this.config.types,
  }: ProcedureRequest): Buffer {
    const charset = this.currentCharset;
    const name = charset.encode(procedure);
    const granted = this.granted.request;
    return encodeRpc(name, params.length === 0 ? [] : this.encodeParams(params, types, 'rpc'), {
      byteOrder: this.config.byteOrder,
      encodeText: charset.encode,
      allowWide: granted.has(RequestCapability.WIDETABLE),
      allowDbRpc2: granted.has(RequestCapability.REQ_DBRPC2),
      recompile,
    });
  }

  /**
   * Each parameter's format and value as the server can read them, knowing
   * its charset and capabilities (src/types/param-encoder.ts), in the
   * session charset; for a language command, a procedure call (`rpc`)
   * or a prepared statement's execution (`dynamic`), which takes BLOBs as
   * a call does but numerics of any size, being positional (LIVE).
   */
  private encodeParams(
    params: readonly ParamInput[],
    types: TypeMapping,
    kind: ParamKind = 'language',
  ): EncodedParam[] {
    return encodeParams(params, this.paramContext(types, kind));
  }

  /** What the parameter encoder needs to know of the session (src/types/param-encoder.ts). */
  private paramContext(types: TypeMapping, kind: ParamKind = 'language'): ParamContext {
    return {
      byteOrder: this.config.byteOrder,
      charset: this.currentCharset,
      serverCharset: this.serverCodecOrUndefined(),
      timeZone: types.timeZone,
      granted: this.granted.request,
      rpc: kind === 'rpc',
      lobUserTypes: kind !== 'language',
    };
  }

  /**
   * The server's own charset (02 §5.1), as the parameter encoder needs it:
   * `undefined` when the login didn't say or the driver has no codec for
   * it, so only ASCII counts as one it holds.
   */
  private serverCodecOrUndefined(): Charset | undefined {
    if (this.serverCodec === null) {
      const name = this.serverCharset;
      this.serverCodec = undefined;
      if (name !== undefined) {
        try {
          this.serverCodec = this.charsets(name);
        } catch (error) {
          if (!(error instanceof AseError && error.code === 'ECHARSET')) throw error;
        }
      }
    }
    return this.serverCodec;
  }

  /**
   * Switches to the charset the server says the session is in,
   * `@@client_csname`: the truth where ENVCHANGE isn't (02 §5.1). Asked
   * with `print`, not `select`: on ASE 15.7 in chained mode a select
   * begins a transaction, and a print doesn't (LIVE). The answer is the
   * message that starts with {@link CSNAME_MARKER}. NULL, which prints
   * as NUL characters, means no conversion, so the server's own charset.
   * One the driver can't convert closes the session with `ECHARSET`, as
   * its ENVCHANGE would: nothing after could be read right.
   *
   * No message means the server ran nothing (`set noexec on`, `set
   * parseonly on`: LIVE, a bare DONE), so no `set char_convert` ran
   * either: the charset stays as it is, or as an ENVCHANGE in the
   * response set it.
   */
  private async syncCharset(): Promise<void> {
    this.charsetChanged = false;
    const sql = `print '${CSNAME_MARKER}%1!', @@client_csname`;
    const payload = encodeLanguage(this.currentCharset.encode(sql), this.config.byteOrder);
    let printed: ServerMessage | undefined;
    await this.send(PacketType.NORMAL, payload, (token) => {
      if (printed !== undefined) return;
      const m = serverMessage(token);
      if (m !== undefined && m.number === 0 && m.severity <= 10) {
        if (m.message.startsWith(CSNAME_MARKER)) printed = m;
      }
    });
    if (printed === undefined) return;
    const value = printed.message.slice(CSNAME_MARKER.length).replaceAll('\0', '').trim();
    const name = value === '' ? this.serverCharset : value;
    if (name === undefined || name === this.currentCharset.name) return;
    try {
      this.useCharset(name);
    } catch (error) {
      this.destroy(error as AseError);
      throw error;
    }
  }

  /**
   * Logs out once the requests before have finished (01 §9): LOGOUT, the
   * server's DONE, then the server closes the connection. Never rejects:
   * if the logout fails, or the server doesn't answer it within 2 s, the
   * connection is destroyed instead.
   */
  close(): Promise<void> {
    if (this.closing === undefined) {
      this.abandonUnread(
        new AseError('ECLOSED', 'the connection was closed before this execution was read'),
      );
      this.closing = this.serialize(() => this.logout());
    }
    return this.closing;
  }

  /**
   * From now on a streamed execution that no reader has taken (iterating
   * it, `rows()`, `collect()`) is cancelled with `reason` once it fills
   * (`highWaterMark`) instead of pausing the connection, and the one paused
   * so now is cancelled at once (D50): the connection is closing, nobody
   * will read it, and waiting would hold the close for good. Executions
   * being read, and requests running or queued, go on as usual.
   */
  abandonUnread(reason: AseError): void {
    this.unreadReason ??= reason;
    const turn = this.current;
    const inFlight = turn !== undefined && this.pending?.turn === turn;
    if (inFlight && turn.paused && turn.unread()) void turn.cancel(this.unreadReason);
  }

  /**
   * Closes the connection now. A request in flight rejects with `error`,
   * or with `ECLOSED`.
   */
  destroy(error?: AseError): void {
    if (this.currentState === 'closed') return;
    this.transport.destroy();
    this.finish(error);
  }

  private async logout(): Promise<void> {
    if (this.currentState === 'closed') return;
    this.setState('closing');
    let timer: NodeJS.Timeout | undefined;
    const after = (ms: number): Promise<'late'> =>
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms, 'late');
      });
    try {
      const answer = this.exchange(PacketType.NORMAL, encodeLogout());
      // Left waiting when the server is silent: the destroy below rejects it.
      answer.catch(noop);
      const tokens = await Promise.race([answer, after(LOGOUT_TIMEOUT_MS)]);
      if (tokens !== 'late') {
        clearTimeout(timer);
        for (const message of serverMessages(tokens)) this.hear(message);
        this.transport.end();
        await Promise.race([this.closed.promise, after(LOGOUT_GRACE_MS)]);
      }
    } catch {
      // The connection is going away whatever went wrong.
    } finally {
      clearTimeout(timer);
    }
    this.destroy();
  }

  /**
   * Sends one message and resolves with the tokens of the response, up to
   * EOM. Only for the login and the logout, which have no request turn of
   * their own; requests go through {@link stream}.
   */
  private async exchange(type: number, payload: Uint8Array): Promise<Token[]> {
    const tokens: Token[] = [];
    await this.send(type, payload, (token) => tokens.push(token));
    return tokens;
  }

  /**
   * Sends one message and hands each token of the response to `onToken`
   * as it arrives, its values decoded as `types` says (D33): every message
   * sets its own, the driver's own requests the defaults, so none decodes
   * by what a request before it asked for. Resolves once the response has
   * been read, up to EOM.
   */
  private send(
    type: number,
    payload: Uint8Array,
    onToken: (token: Token) => void,
    types: TypeMapping = DEFAULT_TYPE_MAPPING,
    turn?: Turn,
  ): Promise<void> {
    if (this.currentState === 'closed') return Promise.reject(this.closedError());
    const stray = this.transport.buffered;
    const unasked = this.pending?.unasked === true ? this.pending : undefined;
    if (this.starting && (stray > 0 || unasked !== undefined)) {
      // The rest of a message the server sent unasked while the session
      // opens, maybe a failed login script's (01 §6.4): it is read first,
      // and fails the session at its end either way. This request waits
      // for it, unsent, and fails with it.
      return new Promise((_, reject) => {
        this.pending = { ...(unasked ?? this.unaskedResponse()), reject };
      });
    }
    if (stray > 0) {
      // Bytes that came while no request was in flight, short of a packet
      // (a whole one fails as it arrives): read as the start of this
      // request's answer, they would leave it waiting for good.
      const what = `the server sent ${plural(stray, 'byte')} with no request in flight`;
      this.destroy(new AseError('EPROTOCOL', what));
      return Promise.reject(this.closedError());
    }
    return new Promise((resolve, reject) => {
      this.pending = {
        onToken,
        last: undefined,
        tail: NO_BYTES,
        resolve,
        reject,
        turn,
        inTransaction: this.transactionOpen,
        attention: undefined,
        messages: this.starting ? [] : undefined,
        unasked: false,
      };
      // The previous response has been read to EOM: nothing is left to
      // decode by its mapping (Rule 2).
      this.parser.context.types = types;
      this.transport.send(type, payload);
    });
  }

  /** What reads a message no request asked for while the session opens (01 §6.4). */
  private unaskedResponse(): PendingResponse {
    return {
      onToken: noop,
      last: undefined,
      tail: NO_BYTES,
      resolve: noop,
      reject: noop,
      turn: undefined,
      inTransaction: this.transactionOpen,
      attention: undefined,
      messages: [],
      unasked: true,
    };
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task);
    this.tail = result.then(noop, noop);
    return result;
  }

  private onPacket(packet: Packet): void {
    // While the session opens, a failed login script's message may come
    // with no request in flight (01 §6.4): read it, to fail with it.
    if (this.pending === undefined && this.starting) this.pending = this.unaskedResponse();
    const pending = this.pending;
    if (pending === undefined) {
      const type = packet.type.toString(16).padStart(2, '0');
      throw new AseError(
        'EPROTOCOL',
        `the server sent a packet (type 0x${type}) with no request in flight`,
      );
    }
    const { parser } = this;
    pending.tail = messageTail(pending.tail, packet.payload);
    if (pending.attention !== undefined && (packet.status & PacketStatus.ATTNACK) !== 0) {
      // The spec's acknowledgement, which ASE never sends (01 §10).
      pending.attention.acked = true;
    }
    if (pending.attention?.unreadable === undefined) {
      try {
        parser.push(packet.payload);
        this.readTokens(pending);
        if (packet.eom) parser.endMessage();
      } catch (error) {
        // A response being dropped may not parse to its end: ASE cuts a
        // text value it was converting short, and what follows it in the
        // message is out of place (03 §8.1). Anything else must parse.
        const attention = pending.attention;
        if (attention === undefined || attention.probes.length > 0) throw error;
        attention.unreadable = error;
      }
    }
    if (!packet.eom) return;

    const attention = pending.attention;
    if (attention !== undefined && attention.probes.length === 0) {
      // The acknowledgement ends its message, readable or not.
      const ack = attentionAck(pending.tail, this.config.byteOrder);
      if (ack !== undefined) {
        attention.acked = true;
        attention.ack = ack;
        if (attention.unreadable !== undefined) pending.last = ack;
      } else if (attention.unreadable !== undefined) {
        throw attention.unreadable;
      }
      if (attention.unreadable !== undefined) {
        attention.unreadable = undefined;
        parser.reset();
      }
    }
    pending.tail = NO_BYTES;
    const last = pending.last;
    if (attention !== undefined) {
      if (!this.cancelStep(attention)) return;
    } else if (pending.unasked || !(last !== undefined && isFinalDone(last))) {
      // A failed login script's message: a lone EED 1638, no DONE (01 §6.4).
      const messages = pending.messages ?? [];
      const final = last !== undefined && isFinalDone(last);
      const failure = final ? undefined : loginScriptFailure(messages, this.startup);
      if (failure !== undefined) {
        this.scriptFailed = messages;
        throw failure;
      }
      if (pending.unasked) {
        throw new AseError('EPROTOCOL', 'the server sent a message with no request in flight');
      }
      // A response ends with a DONE or DONEPROC without MORE (03 §5.6).
      const what = last === undefined ? 'no token' : last.type;
      throw new AseError('EPROTOCOL', `the response ended with ${what}, not a final DONE`);
    }
    // Nothing may follow a response until the next request is sent (Rule
    // 2): bytes already here would be read as the start of its answer.
    // While the session opens, a failed login script's message may: it is
    // read next, as a message no request asked for (01 §6.4).
    const extra = this.transport.buffered;
    if (extra > 0 && !this.starting) {
      throw new AseError(
        'EPROTOCOL',
        `the server sent ${plural(extra, 'byte')} after the response, with no request in flight`,
      );
    }
    this.pending = undefined;
    // After a cancel too: the acknowledgement and the probes' answers carry it (03 §8.3).
    if (last !== undefined && isDone(last)) this.transactionOpen = inTransaction(last);
    // During login the size changes only once the whole login response is in.
    if (this.currentState !== 'loggingIn') this.adoptPacketSize();
    // A streamed request may have paused reading in its last packet: what
    // comes next is the next request's.
    this.transport.resume();
    if (attention === undefined) {
      pending.resolve();
      return;
    }
    clearTimeout(attention.timer);
    if (this.currentState === 'cancelling') this.setState('busy');
    // Stopping a statement that was changing data can cost the whole
    // transaction, and the server says so nowhere but in the DONE (03 §8.3).
    const rolledBack =
      pending.inTransaction &&
      !this.transactionOpen &&
      attention.ack?.tranState === TranState.ABORTED;
    pending.reject(rolledBack ? withRollback(attention.reason) : attention.reason);
  }

  /** Takes the tokens that are complete so far: to the request, or dropped once it is being cancelled. */
  private readTokens(pending: PendingResponse): void {
    const { parser } = this;
    const { debug } = this.config;
    for (let token = parser.next(); token !== undefined; token = parser.next()) {
      if (debug !== undefined) emitDebug(debug, { kind: 'token', token });
      // Also in a response being dropped: what the request did stays done.
      if (token.type === 'ENVCHANGE') this.applyEnvChange(token);
      pending.last = token;
      if (pending.messages !== undefined) {
        const message = serverMessage(token);
        if (message !== undefined) pending.messages.push(message);
      }
      // Read anew for each token: the debug hook may have cancelled the request.
      const attention = pending.attention;
      if (attention === undefined) {
        if (isDone(token) && isAttentionAck(token)) {
          // Reading it as the response would put every later request one answer out of step.
          throw new AseError(
            'EPROTOCOL',
            'the server acknowledged a cancel (a DONE with ATTN) that no request had sent',
          );
        }
        pending.onToken(token);
      } else if (isDone(token)) {
        if (isAttentionAck(token)) {
          attention.acked = true;
          attention.ack = token;
        }
      } else {
        const probe = probeAnswered(token);
        if (probe !== undefined) attention.answer = probe;
      }
    }
  }

  /**
   * A message has ended while a cancel is under way. Returns whether the
   * cancel is over, the connection back in step with the server.
   *
   * First the response is dropped up to the message with the
   * acknowledgement (03 §8.2). A message without it is the request's own
   * response, complete before the attention reached the server: the
   * acknowledgement follows in a message of its own.
   *
   * Then the probes (03 §8.4). After the acknowledgement ASE may send one
   * more DONE unasked (15.7), or throw away the next request and answer it
   * with a bare DONE (16.0 any request, 15.7 a language one): taken for
   * the next request's response, either would leave every later request
   * one answer out of step, or lose a statement without a word. So a
   * probe goes out, whose answer names it, and another for every message
   * that answers none; once one is answered, only the answers to the
   * probes sent after it are still due.
   */
  private cancelStep(attention: Attention): boolean {
    const { probes, answer } = attention;
    attention.answer = undefined;
    if (probes.length === 0) {
      if (attention.acked) this.probe(attention);
      return false;
    }
    if (attention.remaining === undefined) {
      const answered = answer === undefined ? -1 : probes.indexOf(answer);
      if (answered === -1) {
        if (probes.length === MAX_SYNC_PROBES) {
          throw new AseError(
            'EPROTOCOL',
            `the server answered none of the ${probes.length} requests sent to resynchronise after a cancel`,
          );
        }
        this.probe(attention);
        return false;
      }
      attention.remaining = probes.length - 1 - answered;
    } else {
      attention.remaining -= 1;
    }
    return attention.remaining === 0;
  }

  /** Sends the next probe of a cancel, numbered as no probe of this session before it. */
  private probe(attention: Attention): void {
    this.syncProbes += 1;
    attention.probes.push(this.syncProbes);
    const sql = `select ${SYNC_VARIABLE}${this.syncProbes}`;
    const payload = encodeLanguage(this.currentCharset.encode(sql), this.config.byteOrder);
    this.transport.send(PacketType.NORMAL, payload);
  }

  /** Database, charset and packet size changes (03 §7.1); other kinds are ignored. */
  private applyEnvChange(token: EnvChangeToken): void {
    for (const { kind, newValue, oldValue } of token.changes) {
      if (kind === EnvChangeType.DATABASE) {
        this.currentDatabase = newValue;
      } else if (kind === EnvChangeType.CHARSET) {
        this.useCharset(this.charsetAfter(newValue, oldValue));
      } else if (kind === EnvChangeType.PACKET_SIZE) {
        const size = Number(newValue);
        if (!(/^\d+$/.test(newValue) && size > HEADER_LENGTH && size <= MAX_PACKET_LENGTH)) {
          throw new AseError('EPROTOCOL', `the server set the packet size to "${newValue}"`);
        }
        this.newPacketSize = size;
      }
    }
  }

  /**
   * The charset text is in after a CHARSET ENVCHANGE (02 §5.1). An empty
   * new value means no conversion: text is in the server's own charset.
   * At login that is the old value: `iso_1 → utf8`, or `iso_1 → ""` when
   * the server refuses utf8 (01 §6.3). After login, `set char_convert`
   * sends them, and the old value is the previous client charset; ASE also
   * names the server charset when `on` turns conversion back on, though it
   * converts to the charset before `off` again (LIVE). So a change after
   * login is a best guess for the rest of its response, and the request
   * then asks the server ({@link syncCharset}).
   */
  private charsetAfter(newValue: string, oldValue: string): string {
    if (!this.loggedIn) {
      this.serverCharset = oldValue || newValue || undefined;
      return newValue || oldValue;
    }
    this.charsetChanged = true;
    if (newValue === '') {
      this.convertedCharset = this.currentCharset.name;
      return this.serverCharset ?? oldValue;
    }
    if (oldValue === '' && this.convertedCharset !== undefined) return this.convertedCharset;
    return newValue;
  }

  /**
   * Reads and writes text in the charset with this ASE name from now on.
   * Throws `ECHARSET` when there is no codec for it.
   */
  private useCharset(name: string): void {
    const charset = this.charsets(name);
    this.currentCharset = charset;
    this.parser.context.decodeText = charset.decode;
  }

  /** From here on, send and accept packets of the size the server last set (01 §3). */
  private adoptPacketSize(): void {
    if (this.newPacketSize !== undefined) {
      this.currentPacketSize = this.newPacketSize;
      this.newPacketSize = undefined;
    }
    this.transport.packetSize = this.currentPacketSize;
  }

  private onTransportClosed(error: AseError | undefined): void {
    // After LOGOUT the server is expected to close.
    if (this.currentState === 'closing') this.finish(undefined);
    else this.finish(error ?? new AseError('ECLOSED', 'the server closed the connection'));
  }

  private setState(to: SessionState): void {
    const from = this.currentState;
    this.currentState = to;
    const { debug } = this.config;
    if (debug !== undefined && from !== to) emitDebug(debug, { kind: 'state', from, to });
  }

  /**
   * What a request fails with once the session has closed: `ECLOSED`,
   * saying why it closed when something failed, that error as its cause.
   */
  private closedError(): AseError {
    const reason = this.closeReason;
    if (reason === undefined) return new AseError('ECLOSED', 'the connection is closed');
    return new AseError('ECLOSED', `the connection is closed: ${reason.message}`, {
      cause: reason,
    });
  }

  private finish(error: AseError | undefined): void {
    if (this.currentState === 'closed') return;
    this.closeReason = error;
    // They die with the connection (03 §4.3).
    this.statements.clear();
    // First: nothing is in flight any more, whoever hears of the close.
    const pending = this.pending;
    this.pending = undefined;
    clearTimeout(pending?.attention?.timer);
    this.setState('closed');
    pending?.reject(error ?? new AseError('ECLOSED', 'the connection was closed'));
    this.closed.resolve();
    this.onClose?.(error);
  }
}

/**
 * `reason`, saying also that the cancel cost the open transaction: the
 * same code and cause, for a caller who would otherwise carry on as if
 * the transaction's earlier work were still there.
 */
function withRollback(reason: AseError): AseError {
  const message = `${reason.message}; the transaction that was open has been rolled back`;
  return new AseError(reason.code, message, { cause: reason.cause });
}

const NO_BYTES: Buffer = Buffer.alloc(0);

/** A DONE token's length, its token byte included (03 §5.5). */
const DONE_LENGTH = 9;

/** The last bytes of a message, up to a DONE token's worth, after `payload` is added to it. */
function messageTail(tail: Buffer, payload: Buffer): Buffer {
  if (payload.length >= DONE_LENGTH) return payload.subarray(payload.length - DONE_LENGTH);
  return Buffer.concat([tail, payload]).subarray(-DONE_LENGTH);
}

/**
 * The DONE, DONEPROC or DONEINPROC with ATTN that a message's last bytes
 * are, if they are one: a cancel's acknowledgement, which ASE puts at the
 * very end of the message even when what comes before can't be parsed
 * (03 §8.1).
 */
function attentionAck(tail: Buffer, byteOrder: ByteOrder): DoneToken | undefined {
  if (tail.length !== DONE_LENGTH) return undefined;
  const code = tail[0];
  const type =
    code === TokenCode.DONE
      ? 'DONE'
      : code === TokenCode.DONEPROC
        ? 'DONEPROC'
        : code === TokenCode.DONEINPROC
          ? 'DONEINPROC'
          : undefined;
  if (type === undefined) return undefined;
  const le = byteOrder === 'le';
  const status = le ? tail.readUInt16LE(1) : tail.readUInt16BE(1);
  if ((status & DoneStatus.ATTN) === 0) return undefined;
  const tranState = le ? tail.readUInt16LE(3) : tail.readUInt16BE(3);
  const count = le ? tail.readInt32LE(5) : tail.readInt32BE(5);
  return { type, status, tranState, count };
}

/** The number of the probe `token` answers: error 137 for a probe's variable. */
function probeAnswered(token: Token): number | undefined {
  const message = serverMessage(token);
  if (message?.number !== UNDECLARED_VARIABLE) return undefined;
  const probe = SYNC_ANSWER.exec(message.message)?.[1];
  return probe === undefined ? undefined : Number(probe);
}

/** What ends a response: a DONE or DONEPROC without MORE (03 §5.6). */
function isFinalDone(token: Token): token is DoneToken {
  return (token.type === 'DONE' || token.type === 'DONEPROC') && !hasMore(token);
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function onOff(value: boolean): string {
  return value ? 'on' : 'off';
}

function noop(): void {}
