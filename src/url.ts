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
  padFixedLength: boolean,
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
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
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
 * database to the login's default. Percent-encode the user, password and
 * database (`encodeURIComponent`); a tab, newline or `%` in the host is
 * refused rather than dropped or passed on. The query may set `appName`,
 * `clientHostName`, `clientProcessId`, `language`, `charset`,
 * `passwordEncryption`, `rowMode`, `packetSize`, `textSize`,
 * `connectTimeoutMs`, `requestTimeoutMs`, `cancelTimeoutMs`, and `tls`,
 * `keepAlive` and `padFixedLength` (`true`/`false` or `1`/`0`). In the query a `+` is a space,
 * as in a form: write `%2B` for a plus. An empty value (`?appName=`) means
 * the option's default. Any other name is refused, so that a typo isn't
 * ignored; so is `newPassword`, which belongs to one connect, not to a
 * setting. For options a URL can't carry (TLS certificates, `session`,
 * hooks, pool sizes), pass them after the URL, `connect(url, { tls: { ca } })`,
 * or spread the result: `connect({ ...parseConnectionUrl(url), tls: { ca } })`.
 *
 * Throws a `TypeError` for a URL it can't read. The values are checked as
 * the options would be when the connection or pool is made.
 */
export function parseConnectionUrl(url: string | URL): ConnectOptions {
  if (url instanceof URL) url = url.href;
  if (typeof url !== 'string') throw new TypeError('the connection URL must be a string');
  // The URL parser drops these without a word, which would turn a typo in a
  // password into a login failure. Not quoted: the URL may hold a password.
  if (/[\t\n\r]/.test(url) || url !== url.trim()) {
    throw new TypeError('the connection URL holds a tab, a newline or surrounding space');
  }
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
  // sybase: isn't a scheme the URL parser knows, so it leaves the host as
  // written: a % in it would reach DNS still encoded.
  if (host.includes('%')) throw new TypeError('the connection URL host may not be percent-encoded');
  if (parsed.username === '') throw new TypeError('the connection URL has no user');
  if (parsed.hash !== '') throw new TypeError('a connection URL has no #fragment');
  // The parser has already resolved `.` and `..` segments, so look at the
  // path as written: between the authority and the query.
  const written = /^sybase:\/\/[^/?#]*(\/[^?#]*)?/i.exec(url)?.[1] ?? '';
  const path = written.replace(/^\//, '');
  if (path.includes('/')) {
    throw new TypeError('the connection URL path is the database: percent-encode a / in it');
  }
  if (/^(?:\.|%2e){1,2}$/i.test(path)) {
    throw new TypeError('the connection URL names the database . or ..');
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
    // As a form would send an empty field: the option's default.
    if (value === '') continue;
    const param = name as UrlParam;
    (options as Record<UrlParam, unknown>)[param] = PARAMS[param](name, value);
  }
  return options;
}

/**
 * `connect()`'s and `createPool()`'s arguments as options: a string or
 * `URL` is a URL, `more` options on top of it (`more` wins, but for those
 * it leaves `undefined`). With options
 * in the first argument, `more` is a `TypeError`: put them all there.
 */
export function optionsFrom<T extends ConnectOptions>(
  urlOrOptions: string | URL | T,
  more?: Partial<T>,
): T {
  if (typeof urlOrOptions === 'string' || urlOrOptions instanceof URL) {
    const parsed = parseConnectionUrl(urlOrOptions);
    if (more === undefined) return parsed as T;
    if (typeof more !== 'object' || more === null) {
      throw new TypeError('the options after a connection URL must be an object');
    }
    // An option left undefined keeps the URL's (`password: process.env.UNSET`).
    const given = Object.entries(more).filter(([, value]) => value !== undefined);
    return { ...parsed, ...Object.fromEntries(given) } as T;
  }
  if (more !== undefined) {
    throw new TypeError(
      'a second argument goes with a connection URL only: put every option in the first',
    );
  }
  return urlOrOptions;
}
