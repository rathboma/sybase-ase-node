// The session layer (ARCHITECTURE "Session layer"): logs in, keeps the
// state the server reports (database, charset, packet size, spid), runs one
// request at a time, and logs out. It works on tokens; the transport moves
// the bytes.

import type { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { emitDebug, type SkippedDebugToken } from '../diagnostics.ts';
import { AseError, ServerError, type ServerMessage } from '../errors.ts';
import { type Capabilities, RequestCapability } from '../protocol/capabilities.ts';
import { passwordBytes } from '../protocol/login/login-record.ts';
import {
  DEFAULT_PACKET_SIZE,
  HEADER_LENGTH,
  MAX_PACKET_LENGTH,
  PacketType,
} from '../protocol/packet.ts';
import {
  encodeDynamicDealloc,
  encodeDynamicExec,
  encodeDynamicPrepare,
  encodeExecFormat,
} from '../protocol/requests/dynamic.ts';
import { encodeLogout } from '../protocol/requests/logout.ts';
import { encodeOptionList } from '../protocol/requests/optioncmd.ts';
import { TOKEN_DECODERS, type Token } from '../protocol/tokens/decoders.ts';
import { hasError } from '../protocol/tokens/done.ts';
import { type EnvChangeToken, EnvChangeType } from '../protocol/tokens/envchange.ts';
import { MsgId } from '../protocol/tokens/msg.ts';
import { SessionOption } from '../protocol/tokens/optioncmd.ts';
import type { ParamFormat } from '../protocol/tokens/paramfmt.ts';
import { createParseContext, TokenStreamParser } from '../protocol/tokens/token-stream-parser.ts';
import type { BatchResult, ProcedureResult, QueryResult, Row } from '../result.ts';
import { quoteIdentifier } from '../sql/identifier.ts';
import { Transport } from '../transport/transport.ts';
import { encodeParamRows } from '../types/param-batch.ts';
import { DEFAULT_TYPE_MAPPING } from '../types/type-options.ts';
import { noop } from '../util.ts';
import { BatchTracker, packBatch } from './batch.ts';
import { type CharsetResolver, charsetResolver, SessionCharsets } from './charsets.ts';
import { RequestEncoder } from './encode.ts';
import { DEFAULT_HIGH_WATER_MARK, type ExecutionStream } from './execution.ts';
import { interpretLoginResponse, loginScriptFailure, passwordReply } from './login.ts';
import { isDone, isErrorMessage, serverMessage, serverMessages } from './messages.ts';
import { outputParams } from './procedure.ts';
import type { OutputParam } from './response.ts';
import { ResponseChannel } from './response-channel.ts';
import { StatementRegistry, type StatementState } from './statements.ts';
import type { TransactionState } from './transaction.ts';
import { RequestTurn, type Turn, type TurnHost } from './turn.ts';
import type {
  BatchRequest,
  Prepared,
  PreparedExecRequest,
  PrepareRequest,
  ProcedureRequest,
  ResultOptions,
  ServerInfo,
  SessionConfig,
  SessionState,
  SqlRequest,
  WaitOptions,
} from './types.ts';

export type {
  BatchRequest,
  PasswordEncryption,
  Prepared,
  PreparedExecRequest,
  PrepareRequest,
  ProcedureRequest,
  ResultOptions,
  ServerInfo,
  SessionConfig,
  SessionState,
  SqlRequest,
  WaitOptions,
} from './types.ts';

/** "Prepared statement ... does not exist" (LIVE). */
const NO_SUCH_STATEMENT = 590;

/** What a logout's wait resolves with when its time is up. */
const LATE = Symbol('late');

/** What {@link Session.stream} does besides streaming a response. */
interface StreamHooks<R, T extends QueryResult<R> = QueryResult<R>> {
  /** Makes the result `collect()` resolves with (a procedure's output parameters). */
  readonly finish?: ((result: QueryResult<R>, outputs: readonly OutputParam[]) => T) | undefined;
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
 * How a login went, when it didn't throw: `done`, or `retryInClear` when
 * the server offers only an old encryption scheme and `passwordEncryption`
 * is `prefer`, so a new connection should send the password in clear.
 */
export type LoginResult = 'done' | 'retryInClear';

/** EED: the password has expired, but the login is allowed, to change it (01 §7.4). */
const PASSWORD_EXPIRED = 4022;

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
  /** Sends each message and reads its response. */
  private readonly channel: ResponseChannel;
  /** What a streamed request's turn needs of the session. */
  private readonly turnHost: TurnHost;
  private currentState: SessionState = 'loggingIn';
  /** The streamed request whose turn it is, from its send until the connection is done with it. */
  private current: Turn | undefined;
  /** Requests run one after another (Rule 2): each waits for this. */
  private tail: Promise<unknown> = Promise.resolve();
  private closing: Promise<void> | undefined;
  /** Set by {@link abandonUnread}: what an execution that would pause fails with. */
  private unreadReason: AseError | undefined;
  /** Set by {@link abandonUnread}: executions a reader has taken are abandoned too. */
  private abandonClaimed = false;
  private readonly closed = Promise.withResolvers<void>();
  /** Why the session closed, once it has: `undefined` after `close()` or a `destroy()` without reason. */
  private closeReason: AseError | undefined;
  /** The messages of the login, the setup batch and `init`, in the order they came. */
  private readonly startup: ServerMessage[] = [];
  /** The messages of a failed login script's message (EED 1638, 01 §6.4), once one has come. */
  private scriptFailed: ServerMessage[] | undefined;
  /** The login said the password has expired (EED 4022): the server runs nothing but a password change. */
  private expired: ServerMessage | undefined;

  private info: ServerInfo = { name: '', version: '', tdsVersion: '' };
  private sessionSpid = 0;
  private currentDatabase = '';
  /** Which charset text is in, as the login and `set char_convert` move it (02 §5.1). */
  private readonly charsets: SessionCharsets;
  private currentPacketSize = DEFAULT_PACKET_SIZE;
  /** From an ENVCHANGE, to apply once its message has been read (01 §3). */
  private newPacketSize: number | undefined;
  private granted: Capabilities = { request: new Set(), response: new Set() };
  /** Builds the messages of requests, as the session's charset and capabilities are now. */
  private readonly encoder: RequestEncoder;
  /** The statements prepared on this session and not deallocated. */
  private readonly statements = new StatementRegistry();
  /** What the transaction helpers remember of this session (src/session/transaction.ts). */
  readonly transactionState: TransactionState = { restoreIsolation: false, savepoints: 0 };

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
    this.charsets = new SessionCharsets(charsets, config.charset, (charset) => {
      this.parser.context.decodeText = charset.decode;
    });
    this.encoder = new RequestEncoder(config, this.charsets, () => this.granted.request);
    const { debug } = config;
    this.parser = new TokenStreamParser({
      decoders: TOKEN_DECODERS,
      context: {
        ...createParseContext(config.byteOrder),
        decodeText: this.charsets.current.decode,
        padBinary: config.padFixedLength,
      },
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
        packet: (packet) => this.channel.onPacket(packet),
        closed: (error) => this.onTransportClosed(error),
      },
      debug,
    );
    this.channel = new ResponseChannel(
      this.transport,
      this.parser,
      {
        isClosed: () => this.currentState === 'closed',
        closedError: () => this.closedError(),
        destroy: (error) => this.destroy(error),
        envChange: (token) => this.applyEnvChange(token),
        cancelStarted: () => {
          if (this.currentState === 'busy') this.setState('cancelling');
        },
        // During login the size changes only once the whole login response is in.
        responseEnded: () => {
          if (this.currentState !== 'loggingIn') this.adoptPacketSize();
        },
        cancelEnded: () => {
          if (this.currentState === 'cancelling') this.setState('busy');
        },
        language: (sql) => this.encoder.language(sql),
      },
      { byteOrder: config.byteOrder, cancelTimeoutMs: config.cancelTimeoutMs, debug },
      {
        startup: this.startup,
        scriptFailed: (messages) => {
          this.scriptFailed = messages;
        },
      },
    );
    const session = this;
    this.turnHost = {
      inFlight: (turn) => this.channel.inFlight(turn),
      pauseReading: () => this.transport.pause(),
      resumeReading: () => this.transport.resume(),
      interrupt: (turn, reason) => this.channel.cancel(turn, reason),
      get unreadReason() {
        return session.unreadReason;
      },
      get abandonClaimed() {
        return session.abandonClaimed;
      },
      send: (payload, onToken, types, turn) =>
        this.channel.send(PacketType.NORMAL, payload, onToken, types, turn),
    };
  }

  /** The session is still logging in or setting up: messages go to {@link startup}, not {@link onMessage}. */
  private get starting(): boolean {
    return this.channel.isOpening;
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
    return this.channel.inTransaction;
  }

  /**
   * The session charset's ASE name: the client charset asked for (`utf8`
   * unless `config.charset` says otherwise), or the server's when it
   * refused that or `set char_convert` changed it.
   */
  get charset(): string {
    return this.charsets.current.name;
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
      if (old && this.config.passwordEncryption === 'prefer') return 'retryInClear';
      const reply = passwordReply(
        outcome,
        passwordBytes(this.config.password, this.charsets.client),
        this.config.byteOrder,
      );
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
    this.charsets.loginDone();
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
    const charset = this.charsets.current.name;
    const server = this.charsets.server;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the ASCII range
    const ascii = /^[\x00-\x7f]*$/.test(newPassword);
    if (!ascii && server !== undefined && server !== charset && server !== 'utf8') {
      throw new AseError(
        'ECHARSET',
        `a non-ASCII newPassword set over a ${charset} session on a server whose charset is ${server} couldn't be logged in with: connect with charset '${server}' to set it`,
      );
    }
    try {
      this.charsets.current.encode(`${password}${newPassword}`);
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
    this.channel.opened();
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
      () => this.encoder.sql({ sql }),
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
    return this.stream<R>(() => this.encoder.sql(request), request.sql, request);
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
    return this.stream<R>(() => this.encoder.sql({ sql: build() }), undefined, options);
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
    const execution = this.stream<R, ProcedureResult<R>>(
      () => this.encoder.procedureCall(request),
      undefined,
      request,
      { finish },
    );
    return execution.collect();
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
    const id = this.statements.newId();
    let params: readonly ParamFormat[] = [];
    let formatSeen = false;
    let sent = false;
    const encode = (): Buffer => {
      const payload = encodeDynamicPrepare(
        id,
        this.charsets.current.encode(request.sql),
        this.config.byteOrder,
        this.encoder.wide(),
      );
      this.statements.add(id);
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
      const granted = this.granted.request;
      const encoded = this.encoder.params(params, types, 'dynamic');
      const options = { ...this.encoder.options(), wide: this.encoder.wide() };
      format = encoded.length === 0 ? undefined : encodeExecFormat(encoded, options);
      const suppress = this.statements.sending(
        state,
        format,
        granted.has(RequestCapability.REQ_DYNAMIC_SUPPRESS_PARAMFMT),
      );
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
      if (error === undefined && !failed && state !== undefined) {
        this.statements.succeeded(id, state, format);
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
      state = this.statements.take(id);
      return encodeDynamicDealloc(id, this.config.byteOrder, this.encoder.wide());
    };
    return this.stream<never>(encode, undefined, { ...options, errors: 'throw' })
      .collect()
      .then(noop, (error: unknown) => {
        if (error instanceof ServerError && error.number === NO_SUCH_STATEMENT) return;
        if (state !== undefined && this.currentState !== 'closed')
          this.statements.restore(id, state);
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
    for (const id of this.statements.ids()) await this.deallocate(id);
  }

  /** Statement `id` is prepared on this session and hasn't been deallocated, as far as it knows. */
  hasPrepared(id: string): boolean {
    return this.statements.has(id);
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
      const text = this.charsets.current.encode(request.sql);
      const encoded = encodeParamRows(rows, this.encoder.paramContext(types));
      const room = this.currentPacketSize - HEADER_LENGTH;
      // ASE 16.0 SP03 dies on a NULL numeric leading a request; 15.7 doesn't (03 §2.4).
      const major = Number.parseInt(this.info.version, 10);
      const nullNumericLeads = major < 16;
      const packed = packBatch(text, encoded, this.encoder.options(), room, nullNumericLeads);
      starts = packed.starts;
      return packed.payloads;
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
      statementCounts: [...tracker.rowCounts],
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
            partial: resultOf({
              resultSets: [],
              rows: [],
              rowCounts: [],
              statementCounts: [],
              messages: [],
            }),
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
    return turn.abort(new AseError('ECANCEL', 'the request was cancelled'));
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
   * is never sent; in flight, an attention stops it ({@link ResponseChannel.cancel}),
   * and it fails with the cancel's reason once the connection is back in
   * step.
   *
   * `encode` may build several messages (a batch, {@link executeMany}):
   * they go one after the other in the same turn, each once the response
   * to the one before has been read, while `batch.proceed(index)` says to
   * go on; `batch.observe` sees each token before the execution does. The
   * timeout counts from the first send.
   */
  private stream<R, T extends QueryResult<R> = QueryResult<R>>(
    encode: () => Uint8Array | readonly Uint8Array[],
    sql: string | undefined,
    options: ResultOptions,
    { finish, observe, settled, batch }: StreamHooks<R, T> = {},
  ): ExecutionStream<R, T> {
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
    const turn = new RequestTurn<R, T>(
      this.turnHost,
      { rowMode, highWaterMark, errors, ...(finish !== undefined && { finish }) },
      timeoutMs,
    );
    const { execution } = turn;
    // The hooks first, then the execution.
    const observers = [batch?.observe, observe].filter((hook) => hook !== undefined);
    const onToken =
      observers.length === 0
        ? (token: Token): void => execution.push(token)
        : (token: Token): void => {
            for (const hear of observers) hear(token);
            execution.push(token);
          };
    this.serialize(async () => {
      if (!turn.begin()) return;
      this.current = turn;
      try {
        await this.perform(encodeChecked, sql, async (encoded) => {
          const payloads = encoded instanceof Uint8Array ? [encoded] : encoded;
          await turn.send(payloads, onToken, types, batch?.proceed);
          return noop;
        });
      } finally {
        this.current = undefined;
      }
    })
      .then(
        () => {
          settled?.(turn.cancelled);
          turn.end();
        },
        (error: unknown) => {
          settled?.(error ?? new Error('the request failed'));
          turn.fail(error);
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
        const follow = this.charsets.mustSync(sql);
        if (follow && this.currentState !== 'closed') await this.syncCharset();
      }
      return settle();
    } finally {
      if (busy && this.currentState === 'busy') this.setState('ready');
    }
  }

  /**
   * Asks the server which charset the session is in, and switches to it
   * ({@link SessionCharsets.sync}). One the driver can't convert closes
   * the session with `ECHARSET`, as its ENVCHANGE would: nothing after
   * could be read right.
   */
  private async syncCharset(): Promise<void> {
    try {
      await this.charsets.sync(async (sql, onMessage) => {
        const payload = this.encoder.language(sql);
        await this.channel.send(PacketType.NORMAL, payload, (token) => {
          const message = serverMessage(token);
          if (message !== undefined) onMessage(message);
        });
      });
    } catch (error) {
      if (error instanceof AseError && error.code === 'ECHARSET') this.destroy(error);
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
   * will read it, and waiting would hold the close for good. With
   * `claimed`, so is one a reader has taken: a pool's `release()`, whose
   * holder has let go of the connection, can't tell a reader dropped
   * part-way (an iterator neither finished nor returned) from a slow one.
   * `close()` waits for readers (D50). Requests running or queued go on as
   * usual. {@link keepUnread} undoes it.
   */
  abandonUnread(reason: AseError, claimed = false): void {
    this.unreadReason ??= reason;
    this.abandonClaimed ||= claimed;
    const turn = this.current;
    const inFlight = turn !== undefined && this.channel.inFlight(turn);
    if (inFlight && turn.paused && (this.abandonClaimed || turn.unread)) {
      void turn.abort(this.unreadReason);
    }
  }

  /** Executions pause again for their readers: undoes {@link abandonUnread} (a pooled session handed out again). */
  keepUnread(): void {
    this.unreadReason = undefined;
    this.abandonClaimed = false;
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
    // Each wait's timer is cleared once the wait is over.
    const after = async <T>(ms: number, wait: Promise<T>): Promise<T | typeof LATE> => {
      const timer = new AbortController();
      try {
        return await Promise.race([wait, delay(ms, LATE, { signal: timer.signal })]);
      } finally {
        timer.abort();
      }
    };
    try {
      const answer = this.exchange(PacketType.NORMAL, encodeLogout());
      // Left waiting when the server is silent: the destroy below rejects it.
      answer.catch(noop);
      const tokens = await after(LOGOUT_TIMEOUT_MS, answer);
      if (tokens !== LATE) {
        for (const message of serverMessages(tokens)) this.hear(message);
        this.transport.end();
        await after(LOGOUT_GRACE_MS, this.closed.promise);
      }
    } catch {
      // The connection is going away whatever went wrong.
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
    await this.channel.send(type, payload, (token) => tokens.push(token));
    return tokens;
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task);
    this.tail = result.then(noop, noop);
    return result;
  }

  /** Database, charset and packet size changes (03 §7.1); other kinds are ignored. */
  private applyEnvChange(token: EnvChangeToken): void {
    for (const { kind, newValue, oldValue } of token.changes) {
      if (kind === EnvChangeType.DATABASE) {
        this.currentDatabase = newValue;
      } else if (kind === EnvChangeType.CHARSET) {
        this.charsets.envChange(newValue, oldValue);
      } else if (kind === EnvChangeType.PACKET_SIZE) {
        const size = Number(newValue);
        if (!(/^\d+$/.test(newValue) && size > HEADER_LENGTH && size <= MAX_PACKET_LENGTH)) {
          throw new AseError('EPROTOCOL', `the server set the packet size to "${newValue}"`);
        }
        this.newPacketSize = size;
      }
    }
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
    const reject = this.channel.abandon();
    this.setState('closed');
    reject?.(error ?? new AseError('ECLOSED', 'the connection was closed'));
    this.closed.resolve();
    this.onClose?.(error);
  }
}

function onOff(value: boolean): string {
  return value ? 'on' : 'off';
}
