// The session layer (ARCHITECTURE "Session layer"): logs in, keeps the
// state the server reports (database, charset, packet size, spid), runs one
// request at a time, and logs out. It works on tokens; the transport moves
// the bytes.

import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { Charset, CodecHook } from '../charset/index.ts';
import { type DebugHook, emitDebug, type SkippedDebugToken } from '../diagnostics.ts';
import { AseError, type ServerMessage } from '../errors.ts';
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
  PacketType,
} from '../protocol/packet.ts';
import type { Packet } from '../protocol/packet-reader.ts';
import { encodeLanguage, encodeLanguageWithParams } from '../protocol/requests/language.ts';
import { encodeLogout } from '../protocol/requests/logout.ts';
import { encodeRpc } from '../protocol/requests/rpc.ts';
import { TOKEN_DECODERS, type Token } from '../protocol/tokens/decoders.ts';
import { hasMore, inTransaction } from '../protocol/tokens/done.ts';
import { type EnvChangeToken, EnvChangeType } from '../protocol/tokens/envchange.ts';
import { MsgId } from '../protocol/tokens/msg.ts';
import type { RowToken } from '../protocol/tokens/row.ts';
import { createParseContext, TokenStreamParser } from '../protocol/tokens/token-stream-parser.ts';
import type { ErrorMode, ProcedureResult, QueryResult, RowMode } from '../result.ts';
import { quoteIdentifier } from '../sql/identifier.ts';
import { openStream, type SocketFactory } from '../transport/socket.ts';
import { Transport } from '../transport/transport.ts';
import { type EncodedParam, encodeParams, type ParamInput } from '../types/param-encoder.ts';
import { DEFAULT_TYPE_MAPPING, type TypeMapping } from '../types/type-options.ts';
import { type CharsetResolver, charsetResolver } from './charsets.ts';
import { DEFAULT_HIGH_WATER_MARK, ExecutionStream } from './execution.ts';
import { interpretLoginResponse, type LoginNegotiation } from './login.ts';
import { responseError, serverMessages } from './messages.ts';
import { outputParams, type ProcedureParam } from './procedure.ts';
import type { OutputParam } from './response.ts';

/** Everything a session needs, defaults applied (see `ConnectOptions` for the meanings). */
export interface SessionConfig {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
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
  readonly init: string | undefined;
  readonly rowMode: RowMode;
  /** What values decode to, unless a request says otherwise. */
  readonly types: TypeMapping;
  /** 0 for none. */
  readonly connectTimeoutMs: number;
  readonly signal: AbortSignal | undefined;
  readonly socket: SocketFactory | undefined;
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

export type SessionState = 'loggingIn' | 'ready' | 'busy' | 'closing' | 'closed';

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
}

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

/** What a SQL request produced, for the requests the driver makes itself. */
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
const CHAR_CONVERT = /\bchar_convert\b/i;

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
    const stream = await openStream({ host, port, signal: aborted }, config.socket);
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
    await opened.setup();
    return opened;
  } catch (error) {
    session?.destroy();
    throw aborted.aborted ? aborted.reason : error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onSignal);
    aborted.removeEventListener('abort', onAbort);
  }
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
  readonly resolve: () => void;
  readonly reject: (error: AseError) => void;
  /** The streamed request it is, if any: only it may pause reading. */
  readonly turn: Turn | undefined;
}

/** A streamed request's place in the queue. */
interface Turn {
  /** Its message has been sent (or was about to be, when encoding it failed). */
  started: boolean;
  /** Cancelled: not to be sent if it hasn't been. */
  cancelled: boolean;
  /** Settles once the connection is done with it. */
  readonly over: PromiseWithResolvers<void>;
}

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
  /** Requests run one after another (Rule 2): each waits for this. */
  private tail: Promise<unknown> = Promise.resolve();
  private closing: Promise<void> | undefined;
  private readonly closed = Promise.withResolvers<void>();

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

  /**
   * Takes over `stream`. Use {@link openSession}, which also logs in.
   * Throws `ECHARSET` when `config.charset` has no codec.
   */
  constructor(
    stream: Duplex,
    config: SessionConfig,
    charsets: CharsetResolver = charsetResolver(config.codec),
  ) {
    this.config = config;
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
    const { ack, capabilities, spid } = outcome;
    this.info = { name: ack.programName, version: ack.programVersion, tdsVersion: ack.tdsVersion };
    this.sessionSpid = spid;
    this.granted = capabilities;
    this.adoptPacketSize();
    this.loggedIn = true;
    return 'done';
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
   * options, and `use` for the configured database; then the caller's
   * `init` SQL, as a request of its own. Leaves the session ready.
   */
  async setup(): Promise<void> {
    const { textSize, quotedIdentifier, chained, ansiNull, database, init } = this.config;
    const statements = [
      `set textsize ${textSize}`,
      `set quoted_identifier ${onOff(quotedIdentifier)}`,
      `set chained ${onOff(chained)}`,
      `set ansinull ${onOff(ansiNull)}`,
    ];
    if (database !== undefined) statements.push(`use ${quoteIdentifier(database)}`);
    await this.runSql(statements.join('\n'));
    if (init !== undefined) await this.runSql(init);
    if (this.currentState === 'loggingIn') this.setState('ready');
  }

  /**
   * Runs `sql` as one LANGUAGE request, after any request before it.
   * Resolves with the whole response, or rejects with the error it stands
   * for (a `ServerError` for an error-severity message) once all of it has
   * been read, so the session stays usable.
   *
   * After SQL that mentions `char_convert`, or a response that changed the
   * charset, it asks the server which charset the session is in: ASE's
   * ENVCHANGE can be missing or wrong after `set char_convert` (02 §5.1).
   *
   * For the driver's own requests: values decode by the default mapping,
   * whatever the connection's `types`.
   */
  runSql(sql: string): Promise<SqlResponse> {
    return this.request(
      () => this.encodeRequest({ sql }),
      sql,
      async (payload) => {
        const tokens = await this.exchange(PacketType.NORMAL, payload);
        return () => {
          const messages = serverMessages(tokens);
          for (const message of messages) this.onMessage?.(message);
          const error = responseError(tokens);
          if (error !== undefined) throw error;
          return { tokens, messages };
        };
      },
    );
  }

  /**
   * Runs `request.sql` as one LANGUAGE request, with its parameters if it
   * has any, after any request before it, and streams its results: the
   * returned execution's events arrive as the packets do. A parameter
   * that can't be sent, or SQL the session charset can't hold, fails the
   * execution before anything is sent (`EPARAM`, `ECHARSET`). Values
   * decode as `types` says. Follows `set char_convert` as {@link runSql}
   * does, before the execution ends.
   */
  execute<R>(request: SqlRequest): ExecutionStream<R> {
    return this.stream<R>(() => this.encodeRequest(request), request.sql, request);
  }

  /**
   * {@link execute}, collected: resolves with the results, or rejects only
   * once the whole response has been read, so the session stays usable:
   * with a `ServerError` carrying the results as `partial` when the server
   * reported an error (03 §5.7, D12), unless `errors` is `report`.
   */
  query<R>(request: SqlRequest): Promise<QueryResult<R>> {
    return this.execute<R>(request).collect();
  }

  /**
   * Calls `request.procedure` with its parameters as one DBRPC request
   * (03 §3), after any request before it, and resolves with its results,
   * return status and output parameters, keyed as the parameters say
   * ({@link outputParams}). Rejects only once the whole response has been
   * read, as {@link query} does: with a `ServerError` carrying the results
   * as `partial`, output parameters included. A parameter or a name that
   * can't be sent rejects before anything is sent (`EPARAM`, `ECHARSET`).
   * A charset changed by the procedure is followed as {@link runSql} does.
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
    const execution = this.stream<R>(
      () => this.encodeProcedureCall(request),
      undefined,
      request,
      finish,
    );
    return execution.collect() as Promise<ProcedureResult<R>>;
  }

  /**
   * Queues a request whose response streams into an execution (M6.1).
   * `encode` builds its message when its turn comes; the response's tokens
   * go to the execution as they are decoded, as `options.types` says, and
   * the execution may pause reading meanwhile. It ends once the response
   * has been read (and the charset followed, {@link perform}), or fails
   * with what failed the request. Cancelled before its turn, it is never
   * sent; in flight, the rest of its response is read and dropped.
   */
  private stream<R>(
    encode: () => Uint8Array,
    sql: string | undefined,
    options: ResultOptions,
    finish?: (result: QueryResult<R>, outputs: readonly OutputParam[]) => QueryResult<R>,
  ): ExecutionStream<R> {
    const {
      rowMode = this.config.rowMode,
      types = this.config.types,
      errors = 'throw',
      highWaterMark = DEFAULT_HIGH_WATER_MARK,
    } = options;
    const turn: Turn = { started: false, cancelled: false, over: Promise.withResolvers() };
    const inFlight = (): boolean => this.pending !== undefined && this.pending.turn === turn;
    const execution = new ExecutionStream<R>(
      { rowMode, highWaterMark, errors, ...(finish !== undefined && { finish }) },
      {
        pause: () => {
          if (inFlight()) this.transport.pause();
        },
        resume: () => {
          if (inFlight()) this.transport.resume();
        },
        cancel: () => {
          turn.cancelled = true;
          if (!turn.started) return Promise.resolve();
          // TODO(#32): send an attention and drain to its ack. Until then
          // the rest of the response is read, and the execution drops it.
          if (inFlight()) this.transport.resume();
          return turn.over.promise;
        },
      },
    );
    this.serialize(async () => {
      if (turn.cancelled) return;
      turn.started = true;
      await this.perform(encode, sql, async (payload) => {
        await this.send(PacketType.NORMAL, payload, (token) => execution.push(token), types, turn);
        return noop;
      });
    }).then(
      () => {
        turn.over.resolve();
        execution.end();
      },
      (error: unknown) => {
        turn.over.resolve();
        execution.fail(error);
      },
    );
    return execution;
  }

  /**
   * Runs a request once the requests before have finished (Rule 2), the
   * session busy meanwhile. `encode` builds its message then, in the
   * charset the session is in by that time; what can't be sent rejects
   * before anything is. `read` sends the payload, reads the response, and
   * returns how to settle the request. Before settling, after `sql` that
   * mentions `char_convert` or a response that changed the charset, asks
   * the server which charset the session is in (02 §5.1).
   */
  private request<T>(
    encode: () => Uint8Array,
    sql: string | undefined,
    read: (payload: Uint8Array) => Promise<() => T>,
  ): Promise<T> {
    return this.serialize(() => this.perform(encode, sql, read));
  }

  /** The body of {@link request}, run in its turn. */
  private async perform<T>(
    encode: () => Uint8Array,
    sql: string | undefined,
    read: (payload: Uint8Array) => Promise<() => T>,
  ): Promise<T> {
    const busy = this.currentState === 'ready';
    if (busy) this.setState('busy');
    try {
      const settle = await read(encode());
      if (this.charsetChanged || (sql !== undefined && CHAR_CONVERT.test(sql))) {
        await this.syncCharset();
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
    return encodeRpc(name, params.length === 0 ? [] : this.encodeParams(params, types, true), {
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
   * session charset; for a procedure call (`rpc`) or a language command.
   */
  private encodeParams(
    params: readonly ParamInput[],
    types: TypeMapping,
    rpc = false,
  ): EncodedParam[] {
    return encodeParams(params, {
      byteOrder: this.config.byteOrder,
      charset: this.currentCharset,
      serverCharset: this.serverCodecOrUndefined(),
      timeZone: types.timeZone,
      granted: this.granted.request,
      rpc,
    });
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

  /** Sends `sql` as a LANGUAGE request, in the session charset, and resolves with the response. */
  private language(sql: string): Promise<Token[]> {
    const payload = encodeLanguage(this.currentCharset.encode(sql), this.config.byteOrder);
    return this.exchange(PacketType.NORMAL, payload);
  }

  /**
   * Switches to the charset the server says the session is in,
   * `@@client_csname`: the truth where ENVCHANGE isn't (02 §5.1). NULL
   * means no conversion, so the server's own charset. One the driver
   * can't convert closes the session with `ECHARSET`, as its ENVCHANGE
   * would: nothing after could be read right.
   */
  private async syncCharset(): Promise<void> {
    this.charsetChanged = false;
    const tokens = await this.language('select @@client_csname');
    const row = tokens.find((t): t is RowToken => t.type === 'ROW');
    if (row === undefined) {
      throw new AseError('EPROTOCOL', 'the server sent no row for select @@client_csname');
    }
    const [value] = row.values;
    const name = typeof value === 'string' ? value.trim() : this.serverCharset;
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
    this.closing ??= this.serialize(() => this.logout());
    return this.closing;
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
        for (const message of serverMessages(tokens)) this.onMessage?.(message);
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

  /** Sends one message and resolves with the tokens of the response, up to EOM. */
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
    if (this.currentState === 'closed') {
      return Promise.reject(new AseError('ECLOSED', 'the connection is closed'));
    }
    return new Promise((resolve, reject) => {
      this.pending = { onToken, last: undefined, resolve, reject, turn };
      // The previous response has been read to EOM: nothing is left to
      // decode by its mapping (Rule 2).
      this.parser.context.types = types;
      this.transport.send(type, payload);
    });
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task);
    this.tail = result.then(noop, noop);
    return result;
  }

  private onPacket(packet: Packet): void {
    const pending = this.pending;
    if (pending === undefined) {
      const type = packet.type.toString(16).padStart(2, '0');
      throw new AseError(
        'EPROTOCOL',
        `the server sent a packet (type 0x${type}) with no request in flight`,
      );
    }
    const { parser } = this;
    const { debug } = this.config;
    parser.push(packet.payload);
    for (let token = parser.next(); token !== undefined; token = parser.next()) {
      if (debug !== undefined) emitDebug(debug, { kind: 'token', token });
      if (token.type === 'ENVCHANGE') this.applyEnvChange(token);
      pending.last = token;
      pending.onToken(token);
    }
    if (!packet.eom) return;

    parser.endMessage();
    // A response ends with a DONE or DONEPROC without MORE (03 §5.6).
    const last = pending.last;
    if (
      !(last !== undefined && (last.type === 'DONE' || last.type === 'DONEPROC') && !hasMore(last))
    ) {
      const what = last === undefined ? 'no token' : last.type;
      throw new AseError('EPROTOCOL', `the response ended with ${what}, not a final DONE`);
    }
    this.pending = undefined;
    this.transactionOpen = inTransaction(last);
    // During login the size changes only once the whole login response is in.
    if (this.currentState !== 'loggingIn') this.adoptPacketSize();
    // A streamed request may have paused reading in its last packet: what
    // comes next is the next request's.
    this.transport.resume();
    pending.resolve();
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

  private finish(error: AseError | undefined): void {
    if (this.currentState === 'closed') return;
    this.setState('closed');
    const pending = this.pending;
    this.pending = undefined;
    pending?.reject(error ?? new AseError('ECLOSED', 'the connection was closed'));
    this.closed.resolve();
    this.onClose?.(error);
  }
}

function onOff(value: boolean): string {
  return value ? 'on' : 'off';
}

function noop(): void {}
