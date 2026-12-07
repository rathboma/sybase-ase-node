// Connection URLs (#95): `sybase://user:password@host:port/database?charset=utf8`
// as ConnectOptions, for callers who keep one string in their settings, as
// `pg` and `mssql` users do.

import type { ConnectOptions } from './config.ts';

type Writable<T> = { -readonly [K in keyof T]: T[K] };

/** The query parameters a URL may carry, each with how to read its value. */
const PARAMS = {
  appName: text,
  clientHostName: text,
  clientProcessId: text,
  language: text,
  charset: text,
  passwordEncryption: text,
  rowMode: text,
  packetSize: integer,
  textSize: integer,
  connectTimeoutMs: integer,
  requestTimeoutMs: integer,
  cancelTimeoutMs: integer,
  tls: boolean,
  keepAlive: boolean,
} as const satisfies Record<string, (name: string, value: string) => unknown>;

type UrlParam = keyof typeof PARAMS;

function text(_name: string, value: string): string {
  return value;
}

function integer(name: string, value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new TypeError(`${name} in a connection URL must be a whole number, not ${value}`);
  }
  return Number(value);
}

function boolean(name: string, value: string): boolean {
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new TypeError(`${name} in a connection URL must be true or false, not ${value}`);
}

function decode(name: string, value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new TypeError(`the ${name} in a connection URL is not valid percent-encoding`);
  }
}

/**
 * The {@link ConnectOptions} a connection URL names, which `connect()` and
 * `createPool()` also take in place of options:
 *
 * ```ts
 * sybase://user:password@host:5000/database?charset=utf8&tls=true
 * ```
 *
 * The user and the host are required; the port defaults to 5000 and the
 * database to the login's default. Percent-encode `@`, `:`, `/`, `?`, `#`
 * and `%` in the user, password and database. The query may set
 * `appName`, `clientHostName`, `clientProcessId`, `language`, `charset`,
 * `passwordEncryption`, `rowMode`, `packetSize`, `textSize`,
 * `connectTimeoutMs`, `requestTimeoutMs`, `cancelTimeoutMs`, `tls` and
 * `keepAlive` (`true` or `false`). Anything else is refused, so that a typo
 * isn't ignored. For options a URL can't carry (TLS certificates, `session`,
 * hooks), spread the result: `connect({ ...parseConnectionUrl(url), tls: { ca } })`.
 *
 * Throws a `TypeError` for a URL it can't read. The values are checked as
 * the options would be when the connection or pool is made.
 */
export function parseConnectionUrl(url: string): ConnectOptions {
  if (typeof url !== 'string') throw new TypeError('the connection URL must be a string');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Not quoted: it may hold a password.
    throw new TypeError('the connection URL is not a valid URL');
  }
  if (parsed.protocol !== 'sybase:') {
    throw new TypeError(`a connection URL must begin with sybase://, not ${parsed.protocol}//`);
  }
  // `[::1]` is an IPv6 address: the socket wants it without brackets.
  const host = parsed.hostname.replace(/^\[(.*)\]$/, '$1');
  if (host === '') throw new TypeError('the connection URL has no host');
  if (parsed.username === '') throw new TypeError('the connection URL has no user');
  if (parsed.hash !== '') throw new TypeError('a connection URL has no #fragment');
  const path = parsed.pathname.replace(/^\//, '');
  if (path.includes('/')) {
    throw new TypeError('the connection URL path is the database: percent-encode a / in it');
  }

  const options: Writable<ConnectOptions> = {
    host,
    user: decode('user', parsed.username),
  };
  if (parsed.port !== '') options.port = Number(parsed.port);
  if (parsed.password !== '') options.password = decode('password', parsed.password);
  if (path !== '') options.database = decode('database', path);

  const seen = new Set<string>();
  for (const [name, value] of parsed.searchParams) {
    if (!Object.hasOwn(PARAMS, name)) {
      throw new TypeError(`a connection URL can't set ${name}`);
    }
    if (seen.has(name)) throw new TypeError(`the connection URL sets ${name} twice`);
    seen.add(name);
    const param = name as UrlParam;
    (options as Record<UrlParam, unknown>)[param] = PARAMS[param](name, value);
  }
  return options;
}

/** `connect()`'s and `createPool()`'s argument as options: a string is a URL. */
export function optionsFrom<T extends ConnectOptions>(
  urlOrOptions: string | T,
): T | ConnectOptions {
  return typeof urlOrOptions === 'string' ? parseConnectionUrl(urlOrOptions) : urlOrOptions;
}
