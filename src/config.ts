// The public connect options (docs/research/ecosystem.md §4.3), checked and
// with their defaults applied. Options for later milestones (the pool...)
// join as they land.

import { hostname } from 'node:os';
import type { ConnectionOptions } from 'node:tls';
import { type CodecHook, DEFAULT_CHARSET } from './charset/index.ts';
import { checkKnownOptions, checkObject, checkOneOf, type OptionNames } from './check.ts';
import type { DebugHook } from './diagnostics.ts';
import { DEFAULT_APP_NAME, DEFAULT_LOGIN_PACKET_SIZE } from './protocol/login/login-record.ts';
import type { ErrorMode, RowMode } from './result.ts';
import type { PasswordEncryption, SessionConfig } from './session/session.ts';
import { checkIsolationLevel, type IsolationLevel } from './session/transaction.ts';
import type { SocketFactory } from './transport/socket.ts';
import { secureContextFor } from './transport/tls.ts';
import { resolveTypeMapping, type TypeOptions } from './types/type-options.ts';

/** `set` options for the session, sent in the setup batch after login (D22). */
export interface SessionOptions {
  /** `set quoted_identifier`: double quotes delimit identifiers, not strings. Default `true`, as jConnect and jTDS. */
  readonly quotedIdentifier?: boolean | undefined;
  /**
   * `set chained`: chained mode, where the first statement that reads or
   * changes a table begins a transaction (on ASE 15.7 any `select` does),
   * which lasts until `commit()` or `rollback()`: what JDBC calls
   * autocommit off, and what jConnect and jTDS turn on for it. Default
   * `false`, ASE's own default: every statement commits by itself unless
   * a transaction is begun.
   */
  readonly chained?: boolean | undefined;
  /** `set ansinull`: SQL-standard NULL comparisons and warnings. Default `false`, ASE's own default. */
  readonly ansiNull?: boolean | undefined;
  /**
   * `set transaction isolation level`: 0 read uncommitted, 1 read
   * committed, 2 repeatable read, 3 serializable. Default 1, ASE's own
   * default. A transaction begun with an `isolationLevel` of its own puts
   * this one back when it ends (`commit()`, `rollback()`), as ASE keeps a
   * level set inside a transaction for the session: change the session's
   * level here rather than with SQL, which the driver doesn't follow.
   */
  readonly isolationLevel?: IsolationLevel | undefined;
  /**
   * SQL to run after the setup batch and `use`, as a request of its own. An
   * error in it fails the connect; what it returns is dropped.
   */
  readonly init?: string | undefined;
}

export interface ConnectOptions {
  /** The server's host name or address. Passed to the `socket` hook when there is one. */
  readonly host: string;
  /** TCP port. Default 5000. */
  readonly port?: number | undefined;
  /** Login name, at most 30 bytes in the client charset (`charset`), as ASE compares it. */
  readonly user: string;
  /** Only its first 30 bytes count: ASE keeps no more. Default empty. */
  readonly password?: string | undefined;
  /**
   * A new password, used only when the server says the password has
   * expired (EED 4022): the driver then changes it with `sp_password`
   * before the session setup, and the connection opens as usual. Without
   * it such a login fails with `ELOGIN` and `number` 4022, so the caller
   * can ask for one. Ignored when the password hasn't expired.
   *
   * The change is SQL, so the new password crosses the network in clear
   * unless `tls` is on: password encryption covers only the login. ASE
   * keeps its first 30 bytes (warning 9506 in `loginMessages` when it cuts
   * it). A non-ASCII one is refused with `ECHARSET` where the next login
   * couldn't use it: on a server whose charset isn't utf8, unless
   * `charset` is the server's. If the connect fails after the change (a
   * missing `database`, a failing `init`), the error's message says the
   * password was changed: connect with `newPassword` as the password. Not
   * a pool option.
   */
  readonly newPassword?: string | undefined;
  /**
   * How the password crosses the network. `require` (the default)
   * encrypts it (RSA-OAEP with a key and nonce from the server, ENCRYPT3),
   * and fails with `ELOGIN` when the server offers only a scheme from
   * before ASE 15.0.2. `prefer` starts the login again with the password in
   * clear there instead: anything that answers the connection can ask for
   * that, so opt in only for such a server, and use TLS (SAP's drivers
   * make the downgrade opt-in too: jConnect's `RETRY_WITH_NO_ENCRYPTION`,
   * ODBC's `EncryptPassword=2`). `disable` sends it in clear, which servers
   * with `net password encryption reqd` refuse (error 1640).
   */
  readonly passwordEncryption?: PasswordEncryption | undefined;
  /** The database to `use` after login. Default: the login's default database. */
  readonly database?: string | undefined;
  /** Shown in `sysprocesses.program_name`. Default `sybase-ase-node`. */
  readonly appName?: string | undefined;
  /**
   * Shown in `sysprocesses.hostname`. Default: this machine's host name.
   * Longer than 30 bytes is cut to 30; a character that takes more than one
   * byte in the client charset (any non-ASCII one under utf8) becomes `?`.
   * `''` leaves the column NULL.
   */
  readonly clientHostName?: string | undefined;
  /**
   * Shown in `sysprocesses.hostprocess`. Default: this process's id. An app
   * with one connection per window or tab can say which one each is for.
   * It is fixed at login, so every connection of a pool shares it: to name
   * the user per request, run `set clientname '...'` instead. Cut to 30 bytes
   * and charset-limited like `clientHostName`; `''` leaves the column NULL.
   */
  readonly clientProcessId?: string | undefined;
  /** Language for server messages. Default: the login's default language. */
  readonly language?: string | undefined;
  /**
   * The client charset to ask for, by its ASE name (`iso_1`, `cp850`,
   * `sjis`...): what SQL text and character data travel in. Default
   * `utf8`, which ASE converts to and from any server charset, so every
   * character the database holds arrives; set it only for a server that
   * can't. A server that refuses it (EED 2401, 2409 or 2420) leaves the
   * session in its own charset: `conn.charset` says which. The
   * single-byte charsets are built in, converted with ASE's own tables;
   * the multi-byte ones (`sjis`, `eucgb`, `big5`...) need iconv-lite
   * (`npm install iconv-lite`), or a codec from `codec`. Without one,
   * `connect()` rejects with `ECHARSET` before anything is sent.
   */
  readonly charset?: string | undefined;
  /**
   * Codecs for charsets, asked before the driver's own: called with a
   * charset's ASE name (`cp850`) the first time the session needs it,
   * returns `{ encode, decode }`, or `undefined` for the driver's (built
   * in for utf8 and the single-byte charsets, iconv-lite's for the
   * multi-byte ones). For a charset the driver has no codec for, or to
   * read text otherwise (an iso_1 database holding cp1252, say). In a
   * bundled app, where the driver can't load iconv-lite itself, pass
   * `iconvLiteCodecs(iconv)`. Text whose bytes don't decode back to it
   * fails with `ECHARSET`, and so does anything the codec throws; a
   * `decode` that throws also closes the connection, as the rest of the
   * response can't be read.
   */
  readonly codec?: CodecHook | undefined;
  /**
   * Packet size to ask for, 512-65535. Default 512, which lets the server
   * pick its default network packet size. More than the server's `max
   * network packet size` fails the login (EED 4024). `conn.packetSize` is
   * what the server chose.
   */
  readonly packetSize?: number | undefined;
  /**
   * Time allowed for the whole connect: TCP or the socket hook, login and
   * setup. Runs out with `ETIMEOUT`. 0 for none. Default 15000.
   */
  readonly connectTimeoutMs?: number | undefined;
  /**
   * Time allowed for each request, from when it is sent until its whole
   * response has been read, unless the request says otherwise (`timeoutMs`).
   * A request that runs out is cancelled and fails with `ETIMEOUT`; the
   * connection stays usable. Time spent waiting for the requests before
   * it doesn't count, nor does time reading is paused for a streamed
   * result's slow reader (D51): it catches a hung server, not a slow
   * export. Nor does it free a connection held by an execution that is
   * never read, or whose reader stopped for good: bound that with
   * `signal: AbortSignal.timeout(ms)`. 0 for none, the default: a query
   * may run as long as it likes.
   */
  readonly requestTimeoutMs?: number | undefined;
  /**
   * Time allowed for the server to acknowledge a cancel (`cancel()`, an
   * aborted `signal`, a request timeout, leaving a streaming loop). If it
   * doesn't, the connection is closed with `ECANCEL_TIMEOUT`, as nothing
   * more can be read from it. 0 for none. Default 5000.
   */
  readonly cancelTimeoutMs?: number | undefined;
  /**
   * TCP keepalive: probes on an idle connection, so that one whose peer
   * has gone (a firewall dropped it, the server host died) closes with
   * `ESOCKET` rather than hanging the next request. `true` (the default)
   * starts probing after 30 s idle, `{ initialDelayMs }` after that long
   * (1000 or more: the system counts whole seconds), `false` never. Not
   * applied to a stream the `socket` hook opens.
   */
  readonly keepAlive?: boolean | { readonly initialDelayMs: number } | undefined;
  /**
   * Fixed-length values padded to their length, as jConnect gives them: a
   * nullable `char(n)` with blanks (the server pads it when asked, response
   * capability 34) and a nullable `binary(n)` with zeros (the driver pads
   * it). Without it, which is the default and what isql shows, ASE strips
   * them, since it stores them as `varchar` and `varbinary`; a NOT NULL one
   * comes padded either way. Nullable `nchar(n)` and `unichar(n)` stay
   * stripped, as in jConnect (LIVE). The server pads a char to n bytes of
   * the session charset, so a value with characters that take more bytes
   * there than in the server's charset (`é` from an iso_1 server to a utf8
   * session) gets fewer blanks than a NOT NULL one; set `charset` to the
   * server's for the full padding.
   */
  readonly padFixedLength?: boolean | undefined;
  /**
   * `set textsize`: the most bytes of a text, image or unitext value the
   * server sends. ASE's default, 32768, truncates large values silently.
   * 1 to 2147483647; default 2147483647 (D8). Not 0, which ASE reads as
   * its 32 KB default (LIVE).
   */
  readonly textSize?: number | undefined;
  readonly session?: SessionOptions | undefined;
  /**
   * How `query()` returns rows unless told otherwise: `object` (the
   * default), keyed by column name, or `array`, the values in column
   * order. Prefer `array` where columns may share a name
   * (`select a.id, b.id`): in an object the later one wins.
   */
  readonly rowMode?: RowMode | undefined;
  /**
   * What values of the types JavaScript has no exact match for decode to,
   * unless a request says otherwise: `bigint` and `unsigned bigint`
   * (`bigint: 'bigint' | 'string' | 'number'`, default `bigint`),
   * `numeric`, `decimal` and the money types (`decimal: 'string' |
   * 'number'`, default an exact `string`), and the date and time types
   * (`dateTime: 'string' | 'date'`, default a `string` of the server's
   * wall-clock time, such as `2026-10-12 13:14:15.996`; with `date`,
   * `timeZone: 'utc' | 'local'` says which fields of the `Date` hold it,
   * default `utc`). See {@link TypeOptions}.
   */
  readonly types?: TypeOptions | undefined;
  /**
   * Opens the stream to the server instead of a TCP connection to
   * `host:port`, for an SSH tunnel say. It gets `host`, `port` and an
   * `AbortSignal` that fires if the connect times out or is aborted. With
   * `tls`, TLS runs over this stream, and a `net.Socket` gets Nagle turned
   * off; for another stream, turn it off on the socket underneath, or each
   * request of several packets waits some 40 ms (docs/protocol/01 §8.2).
   */
  readonly socket?: SocketFactory | undefined;
  /**
   * TLS from the first byte, for a server's SSL port: ASE has no upgrade
   * within the connection, so the port decides. `true` for Node's
   * defaults, or options for `tls.connect` (`ca` for a private CA,
   * `rejectUnauthorized: false` to skip validation, `cert` and `key` for a
   * client certificate...). Runs over the `socket` hook's stream when there
   * is one. The certificate is checked against `servername`, else `host`:
   * ASE certificates carry the server name (`DB_TEST`) as their CN, so
   * pass that as `servername` when the certificate doesn't also name the
   * host. Servers that speak only TLS 1.0 (ASE 15.7, 16.0 SP02) need
   * `minVersion: 'TLSv1'` and `ciphers: 'DEFAULT@SECLEVEL=0'`. A failed
   * handshake rejects with `ETLS`, and so does a TLS port reached without
   * this option; options OpenSSL can't use (a wrong key passphrase) reject
   * with `ETLS` before anything is sent. The connection's `host`, `port` and
   * `socket` say where, so `host`, `port`, `path` and `socket` can't be set
   * here; nor can `secureContext`: the driver makes the context from these
   * options, adding one ASE needs (docs/protocol/01 §8.2).
   */
  readonly tls?: boolean | TlsOptions | undefined;
  /**
   * Aborts the connect, which then rejects with `ECANCEL` (its `cause` the
   * signal's reason) and closes what it had opened. No effect once
   * connected: a request takes its own `signal`.
   */
  readonly signal?: AbortSignal | undefined;
  /**
   * Hears every packet sent and received (`{ kind: 'packet', dir, bytes }`),
   * every token the server sends (`{ kind: 'token', token }`) and every
   * change of state (`{ kind: 'state', from, to }`), as they happen, from
   * the first byte of the login. A token's values are decoded as its
   * request's `types` say (strings for dates by default); the packets
   * hold the exact bytes. `sybase-ase-node/debug` turns the packets
   * into a capture file that `tools/capture-dump.mjs` reads.
   *
   * The packets hold everything sent, the login's password included when it
   * goes in clear (`passwordEncryption: 'disable'`, or a server too old to
   * encrypt it): keep recordings private. The hook must not throw; if it
   * does, the error is rethrown as an uncaught exception and the
   * connection carries on.
   */
  readonly debug?: DebugHook | undefined;
}

/** Options for `tls.connect`, less those the connection decides. */
export type TlsOptions = Omit<
  ConnectionOptions,
  'host' | 'port' | 'path' | 'socket' | 'secureContext'
>;

export const DEFAULT_PORT = 5000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
export const DEFAULT_CANCEL_TIMEOUT_MS = 5000;
/** How long a connection is idle before `keepAlive: true` starts probing. */
export const DEFAULT_KEEP_ALIVE_DELAY_MS = 30_000;
/** The longest delay a timer takes: 2^31 - 1 ms, some 24 days. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** The largest `set textsize`: 2^31 - 1. */
export const MAX_TEXT_SIZE = 2_147_483_647;
const PASSWORD_ENCRYPTION: readonly PasswordEncryption[] = ['require', 'prefer', 'disable'];
const ROW_MODES: readonly RowMode[] = ['object', 'array'];

/** Every option `connect()` takes. */
export const CONNECT_OPTIONS: OptionNames<ConnectOptions> = {
  host: true,
  port: true,
  user: true,
  password: true,
  newPassword: true,
  passwordEncryption: true,
  database: true,
  appName: true,
  clientHostName: true,
  clientProcessId: true,
  language: true,
  charset: true,
  codec: true,
  packetSize: true,
  connectTimeoutMs: true,
  requestTimeoutMs: true,
  cancelTimeoutMs: true,
  keepAlive: true,
  padFixedLength: true,
  textSize: true,
  session: true,
  rowMode: true,
  types: true,
  socket: true,
  tls: true,
  signal: true,
  debug: true,
};

const SESSION_OPTIONS: OptionNames<SessionOptions> = {
  quotedIdentifier: true,
  chained: true,
  ansiNull: true,
  isolationLevel: true,
  init: true,
};

/**
 * Checks `options` and fills in the defaults. Throws a `TypeError` or
 * `RangeError` for an option that can't be right; the login record checks
 * the user name and other strings when it is built.
 */
export function resolveConfig(
  options: ConnectOptions,
  known: Readonly<Record<string, true>> = CONNECT_OPTIONS,
): SessionConfig {
  checkObject('options', options);
  checkKnownOptions('options', options, known);
  const { host, user } = options;
  const session = options.session ?? {};
  if (typeof host !== 'string' || host === '')
    throw new TypeError('host must be a non-empty string');
  if (typeof user !== 'string') throw new TypeError('user must be a string');
  const port = options.port ?? DEFAULT_PORT;
  checkInteger('port', port, 1, 65535);
  const packetSize = options.packetSize ?? DEFAULT_LOGIN_PACKET_SIZE;
  checkInteger('packetSize', packetSize, 512, 65535);
  const connectTimeoutMs = checkTimeout(
    'connectTimeoutMs',
    options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
  );
  const requestTimeoutMs = checkTimeout('requestTimeoutMs', options.requestTimeoutMs ?? 0);
  const cancelTimeoutMs = checkTimeout(
    'cancelTimeoutMs',
    options.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS,
  );
  const textSize = options.textSize ?? MAX_TEXT_SIZE;
  // 0 would be ASE's 32 KB default (LIVE): what this option exists to avoid.
  checkInteger('textSize', textSize, 1, MAX_TEXT_SIZE);
  checkOptionalString('password', options.password);
  checkOptionalString('database', options.database);
  checkOptionalString('appName', options.appName);
  checkOptionalString('clientHostName', options.clientHostName);
  checkOptionalString('clientProcessId', options.clientProcessId);
  checkOptionalString('language', options.language);
  checkObject('session', session);
  checkKnownOptions('session', session, SESSION_OPTIONS);
  checkOptionalBoolean('padFixedLength', options.padFixedLength);
  checkOptionalBoolean('session.quotedIdentifier', session.quotedIdentifier);
  checkOptionalBoolean('session.chained', session.chained);
  checkOptionalBoolean('session.ansiNull', session.ansiNull);
  checkOptionalString('session.init', session.init);
  const passwordEncryption = checkOneOf(
    'passwordEncryption',
    options.passwordEncryption ?? 'require',
    PASSWORD_ENCRYPTION,
  );
  const rowMode = checkRowMode(options.rowMode ?? 'object');
  const types = resolveTypeMapping(options.types);
  if (options.socket !== undefined && typeof options.socket !== 'function') {
    throw new TypeError('socket must be a function returning a promise of a stream');
  }
  const tls = resolveTls(options.tls);
  if (options.debug !== undefined && typeof options.debug !== 'function') {
    throw new TypeError('debug must be a function');
  }
  const charset = options.charset ?? DEFAULT_CHARSET.name;
  if (typeof charset !== 'string' || charset === '') {
    throw new TypeError('charset must be a non-empty string');
  }
  checkOptionalString('newPassword', options.newPassword);
  if (options.codec !== undefined && typeof options.codec !== 'function') {
    throw new TypeError('codec must be a function from a charset name to { encode, decode }');
  }
  return {
    host,
    port,
    user,
    password: options.password ?? '',
    newPassword: options.newPassword,
    passwordEncryption,
    // An empty name, as a form might send, means none.
    database: options.database || undefined,
    appName: options.appName ?? DEFAULT_APP_NAME,
    hostName: options.clientHostName ?? hostname(),
    hostProcess: options.clientProcessId ?? String(process.pid),
    language: options.language ?? '',
    // ASE's names are lowercase; ENVCHANGE and @@client_csname report them so.
    charset: charset.toLowerCase(),
    codec: options.codec,
    packetSize,
    textSize,
    quotedIdentifier: session.quotedIdentifier ?? true,
    chained: session.chained ?? false,
    ansiNull: session.ansiNull ?? false,
    isolationLevel: checkIsolationLevel('session.isolationLevel', session.isolationLevel ?? 1),
    init: session.init?.trim() ? session.init : undefined,
    rowMode,
    types,
    connectTimeoutMs,
    requestTimeoutMs,
    cancelTimeoutMs,
    keepAliveDelayMs: keepAliveDelay(options.keepAlive ?? true),
    padFixedLength: options.padFixedLength ?? false,
    signal: options.signal === undefined ? undefined : checkSignal(options.signal),
    socket: options.socket,
    tls,
    byteOrder: 'le',
    debug: options.debug,
  };
}

/** Throws a `TypeError` unless `value` is a string, or null or undefined (the default). */
function checkOptionalString(name: string, value: unknown): void {
  if (value != null && typeof value !== 'string') {
    throw new TypeError(`${name} must be a string`);
  }
}

/** Throws a `TypeError` unless `value` is a boolean, or null or undefined (the default). */
function checkOptionalBoolean(name: string, value: unknown): void {
  if (value != null && typeof value !== 'boolean') {
    throw new TypeError(`${name} must be a boolean`);
  }
}

/** `value` if it is a {@link RowMode}; throws a `RangeError` otherwise. */
export function checkRowMode(value: RowMode): RowMode {
  return checkOneOf('rowMode', value, ROW_MODES);
}

const ERROR_MODES: readonly ErrorMode[] = ['throw', 'report'];

/** `value` if it is an {@link ErrorMode}; throws a `RangeError` otherwise. */
export function checkErrorMode(value: ErrorMode): ErrorMode {
  return checkOneOf('errors', value, ERROR_MODES);
}

/** `value` if it is a whole number of events, 0 or more; throws a `RangeError` otherwise. */
export function checkHighWaterMark(value: number): number {
  if (!(Number.isSafeInteger(value) && value >= 0)) {
    throw new RangeError(`highWaterMark must be a whole number, 0 or more, not ${String(value)}`);
  }
  return value;
}

/** `value` if it is a time in ms a timer can take, 0 for none; throws a `RangeError` otherwise. */
export function checkTimeout(name: string, value: number): number {
  checkInteger(name, value, 0, MAX_TIMEOUT_MS);
  return value;
}

/** `value` if it is an `AbortSignal`, of any realm; throws a `TypeError` otherwise. */
export function checkSignal(value: AbortSignal): AbortSignal {
  const signal = value as Partial<AbortSignal> | null;
  if (
    typeof signal !== 'object' ||
    signal === null ||
    typeof signal.aborted !== 'boolean' ||
    typeof signal.addEventListener !== 'function'
  ) {
    throw new TypeError('signal must be an AbortSignal');
  }
  return value;
}

/**
 * The options for `tls.connect`, with the secure context made from them
 * (`secureContextFor`), or `undefined` for no TLS.
 */
function resolveTls(tls: boolean | TlsOptions | undefined): ConnectionOptions | undefined {
  if (tls === undefined || tls === false) return undefined;
  const options: ConnectionOptions = tls === true ? {} : tls;
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('tls must be a boolean or options for tls.connect');
  }
  for (const key of ['host', 'port', 'path', 'socket'] as const) {
    if (options[key] !== undefined) {
      throw new TypeError(
        `tls.${key} can't be set: the connection's host, port and socket say where`,
      );
    }
  }
  if (options.secureContext !== undefined) {
    throw new TypeError(
      "tls.secureContext can't be set: the driver makes it from the other options, adding " +
        'one ASE needs; pass those (ca, cert, key...) instead',
    );
  }
  return { ...options, secureContext: secureContextFor(options) };
}

/** How long idle before keepalive probes start, or `undefined` for no keepalive. */
function keepAliveDelay(
  keepAlive: boolean | { readonly initialDelayMs: number },
): number | undefined {
  if (keepAlive === false) return undefined;
  if (keepAlive === true) return DEFAULT_KEEP_ALIVE_DELAY_MS;
  if (typeof keepAlive !== 'object' || keepAlive === null) {
    throw new TypeError('keepAlive must be a boolean or { initialDelayMs }');
  }
  const { initialDelayMs } = keepAlive;
  // The system counts it in seconds: under one it would mean its own default, hours.
  checkInteger('keepAlive.initialDelayMs', initialDelayMs, 1000, MAX_TIMEOUT_MS);
  return initialDelayMs;
}

/** Throws a `RangeError` unless `value` is an integer from `min` to `max`. */
export function checkInteger(name: string, value: number, min: number, max: number): void {
  if (!(Number.isInteger(value) && value >= min && value <= max)) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}, not ${value}`);
  }
}
