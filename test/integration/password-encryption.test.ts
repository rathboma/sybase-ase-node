// Password encryption against the live server (docs/protocol/01 §7.2):
// what crosses the network in each mode, and non-ASCII passwords. The
// server setting that requires encryption is in serial/.

import { connect as tcpConnect } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, expect, it } from 'vitest';
import { type ConnectOptions, resolveConfig } from '../../src/config.ts';
import { type Connection, connect } from '../../src/connection.ts';
import { AseError, ServerError } from '../../src/errors.ts';
import { PacketReader } from '../../src/protocol/packet-reader.ts';
import { openSession } from '../../src/session/open.ts';
import type { Session } from '../../src/session/session.ts';
import type { SocketFactory } from '../../src/transport/socket.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, saPassword } = serverConfig;
const AS_TEST_USER: ConnectOptions = { host, port, user, password };
const AS_SA: ConnectOptions = { host, port, user: 'sa', password: saPassword };

const open: (Connection | Session)[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

async function connected(options: ConnectOptions): Promise<Connection> {
  const conn = await connect(options);
  open.push(conn);
  return conn;
}

async function rejection(promise: Promise<unknown>): Promise<AseError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(AseError);
  return error as AseError;
}

/**
 * Closes the login's connections, then drops it: `sp_droplogin` leaves an
 * active login be, with a warning, not an error.
 */
async function dropLogin(sa: Session, login: string, conns: Connection[]): Promise<void> {
  await Promise.all(conns.splice(0).map((c) => c.close()));
  await sa.runSql(`sp_droplogin '${login}'`);
  const { messages } = await sa.runSql(
    `if exists (select 1 from master..syslogins where name = '${login}') print 'left'`,
  );
  expect(messages.map((m) => m.message)).toEqual([]);
}

/** A TCP socket hook that keeps what the client sends. */
function tapped(): { socket: SocketFactory; sent: () => Buffer } {
  const chunks: Buffer[] = [];
  const socket: SocketFactory = (options) =>
    new Promise<Duplex>((resolve, reject) => {
      const s = tcpConnect({ host: options.host, port: options.port });
      const write = s.write.bind(s) as (chunk: Buffer, ...rest: unknown[]) => boolean;
      s.write = ((chunk: Buffer, ...rest: unknown[]) => {
        chunks.push(Buffer.from(chunk));
        return write(chunk, ...rest);
      }) as typeof s.write;
      s.once('connect', () => resolve(s));
      s.once('error', reject);
    });
  return { socket, sent: () => Buffer.concat(chunks) };
}

/** The payload of the first message in `bytes`: the login record and CAPABILITY. */
function loginMessage(bytes: Buffer): Buffer {
  const reader = new PacketReader();
  reader.push(bytes);
  const payloads: Buffer[] = [];
  for (let packet = reader.next(); packet !== undefined; packet = reader.next()) {
    payloads.push(packet.payload);
    if (packet.eom) break;
  }
  return Buffer.concat(payloads);
}

describeIntegration('password encryption, live', () => {
  it.each(['require', 'prefer'] as const)(
    '%s: the password never crosses the network in clear',
    async (passwordEncryption) => {
      const { socket, sent } = tapped();
      const conn = await connected({ ...AS_TEST_USER, passwordEncryption, socket });
      expect(conn.state).toBe('ready');
      // The login record: lseclogin 0xA1, no lpw.
      const login = loginMessage(sent());
      expect(login[514]).toBe(0xa1);
      expect(login[92]).toBe(0);
      expect(sent().includes(Buffer.from(password))).toBe(false);
    },
  );

  it('disable: the password in clear', async () => {
    const { socket, sent } = tapped();
    const conn = await connected({ ...AS_TEST_USER, passwordEncryption: 'disable', socket });
    expect(conn.state).toBe('ready');
    expect(loginMessage(sent())[514]).toBe(0);
    expect(sent().includes(Buffer.from(password))).toBe(true);
  });

  it.each(['require', 'disable'] as const)(
    '%s, a wrong password: ELOGIN with server message 4002',
    async (passwordEncryption) => {
      const error = await rejection(
        connect({ ...AS_TEST_USER, password: `${password}-wrong`, passwordEncryption }),
      );
      expect(error).toBeInstanceOf(ServerError);
      expect(error).toMatchObject({ code: 'ELOGIN', number: 4002 });
    },
  );

  it('a non-ASCII password logs in in the server charset, as SAP clients do', async () => {
    const sa = await openSession(resolveConfig(AS_SA));
    open.push(sa);
    const charset = (
      await sa.runSql(
        `declare @c varchar(30)
         select @c = name from master..syscharsets
         where id = (select value from master..sysconfigures where name = 'default character set id')
         print '%1!', @c`,
      )
    ).messages[0]?.message;
    const login = `pw_${process.pid}_${Date.now() % 100_000}`;
    const theirs: Connection[] = [];
    const secret = 'pässwörd1';
    await sa.runSql(`sp_addlogin ${login}, '${secret}'`);
    try {
      for (const passwordEncryption of ['require', 'disable'] as const) {
        const attempt = connect({ host, port, user: login, password: secret, passwordEncryption });
        if (charset === 'utf8') {
          const conn = await attempt;
          theirs.push(conn);
          expect(conn.state).toBe('ready');
        } else {
          // ASE stores the password in its charset and converts nothing at
          // login: with a utf8 client an iso_1 server refuses it, SAP's
          // isql -Jutf8 included (01 §7.1)...
          expect(await rejection(attempt)).toMatchObject({ code: 'ELOGIN', number: 4002 });
          // ...and takes it in its own charset, as isql -Jiso_1 sends it (D24).
          const conn = await connect({
            host,
            port,
            user: login,
            password: secret,
            passwordEncryption,
            charset,
          });
          theirs.push(conn);
          expect(conn.charset).toBe(charset);
        }
      }
    } finally {
      await dropLogin(sa, login, theirs);
    }
  });

  it('a non-ASCII login name logs in in the client charset (01 §6.3)', async () => {
    const sa = await openSession(resolveConfig(AS_SA));
    open.push(sa);
    const charset = (
      await sa.runSql(
        `declare @c varchar(30)
         select @c = name from master..syscharsets
         where id = (select value from master..sysconfigures where name = 'default character set id')
         print '%1!', @c`,
      )
    ).messages[0]?.message;
    const login = `josé_${process.pid % 100_000}`;
    const theirs: Connection[] = [];
    await sa.runSql(`sp_addlogin '${login}', 'secret12'`);
    try {
      const as = (clientCharset: string): Promise<Connection> =>
        connect({ host, port, user: login, password: 'secret12', charset: clientCharset });
      // The server's own charset: no conversion, and the name matches.
      const conn = await as(charset ?? 'utf8');
      theirs.push(conn);
      const { rows } = await conn.query<{ n: string }>('select suser_name() n');
      expect(rows[0]?.n).toBe(login);
      // utf8 on an iso_1 server fails, as a non-ASCII password does (01 §7.1);
      // iso_1 on a utf8 server is converted, and logs in.
      const other = charset === 'utf8' ? 'iso_1' : 'utf8';
      if (charset === 'utf8') {
        const converted = await as(other);
        theirs.push(converted);
        expect(converted.state).toBe('ready');
      } else {
        expect(await rejection(as(other))).toMatchObject({ code: 'ELOGIN', number: 4002 });
      }
      if (charset === 'utf8') {
        // Beyond Latin-1: only a utf8 client can say it.
        const wide = `u日本_${process.pid % 100_000}`;
        await sa.runSql(`sp_addlogin '${wide}', 'secret12'`);
        try {
          const c = await connect({ host, port, user: wide, password: 'secret12' });
          theirs.push(c);
          expect((await c.query<{ n: string }>('select suser_name() n')).rows[0]?.n).toBe(wide);
        } finally {
          await dropLogin(sa, wide, theirs);
        }
      }
    } finally {
      await dropLogin(sa, login, theirs);
    }
  });
});
