// connect() against the live server (docs/protocol/01 §6-9): login,
// session setup, refusals, and the logout ending the server's session.
// Rows can't be read until M3, so the checks read `print` output.

import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { Duplex } from 'node:stream';
import { afterEach, expect, it, onTestFinished } from 'vitest';
import { type ConnectOptions, resolveConfig } from '../../src/config.ts';
import { type Connection, connect } from '../../src/connection.ts';
import { AseError, ServerError } from '../../src/errors.ts';
import { openSession } from '../../src/session/open.ts';
import type { Session } from '../../src/session/session.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database, saPassword } = serverConfig;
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

/** A session, whose `runSql` gives the raw tokens. */
async function session(options: ConnectOptions): Promise<Session> {
  const s = await openSession(resolveConfig(options));
  open.push(s);
  return s;
}

/** What `sql` prints, one string per message. */
async function printed(s: Session, sql: string): Promise<string[]> {
  return (await s.runSql(sql)).messages.map((m) => m.message);
}

/** `@@<name>` as `print` shows it. */
async function global(s: Session, name: string): Promise<string> {
  const [value] = await printed(s, `declare @v int select @v = @@${name} print '%1!', @v`);
  return value ?? '';
}

async function rejection(promise: Promise<unknown>): Promise<AseError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(AseError);
  return error as AseError;
}

describeIntegration('connect(), live', () => {
  it('logs in as sa', async () => {
    const conn = await connected(AS_SA);
    expect(conn.state).toBe('ready');
    expect(conn.database).toBe('master');
    expect(conn.serverInfo.name).toBe('ASE');
    expect(conn.serverInfo.version).toMatch(/^1[56]\.\d+\.\d+\.\d+$/);
    expect(conn.serverInfo.tdsVersion).toBe('5.0.0.0');
    expect(conn.spid).toBeGreaterThan(0);
    // The default network packet size of both test servers.
    expect(conn.packetSize).toBe(2048);
    expect(conn.charset).toBe('utf8');
    expect(conn.serverCapabilities.request.size).toBeGreaterThan(0);
  });

  it('logs in as the test user, into its database', async () => {
    const conn = await connected({ ...AS_TEST_USER, database });
    expect(conn.database).toBe(database);
  });

  it('clientHostName and clientProcessId show in sysprocesses', async () => {
    const conn = await connected({
      ...AS_TEST_USER,
      clientHostName: 'gui-host',
      clientProcessId: 'tab 3',
    });
    const { rows } = await conn.query<{ hostname: string; hostprocess: string }>(
      'select hostname, hostprocess from master..sysprocesses where spid = @@spid',
    );
    expect(rows[0]?.hostname.trim()).toBe('gui-host');
    expect(rows[0]?.hostprocess.trim()).toBe('tab 3');
  });

  it('connects from a connection URL', async () => {
    const enc = encodeURIComponent;
    const url =
      `sybase://${enc(user)}:${enc(password)}@${host.includes(':') ? `[${host}]` : host}:${port}` +
      `/${enc(database)}?appName=url%20test&clientProcessId=from-url`;
    const conn = await connect(url);
    open.push(conn);
    const { rows } = await conn.query<{ db: string; program_name: string; hostprocess: string }>(
      'select db_name() as db, program_name, hostprocess from master..sysprocesses where spid = @@spid',
    );
    expect(rows[0]?.db).toBe(database);
    expect(rows[0]?.program_name.trim()).toBe('url test');
    expect(rows[0]?.hostprocess.trim()).toBe('from-url');
  });

  it('the spid is @@spid', async () => {
    const s = await session(AS_TEST_USER);
    expect(await global(s, 'spid')).toBe(String(s.spid));
  });

  it('sets the session up: textsize, quoted_identifier on, chained and ansinull off', async () => {
    const s = await session(AS_TEST_USER);
    expect(await global(s, 'textsize')).toBe('2147483647');
    expect(await global(s, 'tranchained')).toBe('0');
    // Double quotes delimit an identifier.
    await s.runSql('create table #q ("a b" int)');
    // Transact-SQL NULL comparison: NULL = NULL holds.
    expect(await printed(s, "declare @n int if @n = null print 'equal' else print 'not'")).toEqual([
      'equal',
    ]);
  });

  it('applies the session options it is given, then runs init', async () => {
    const s = await session({
      ...AS_TEST_USER,
      session: {
        quotedIdentifier: false,
        chained: true,
        ansiNull: true,
        init: 'set textsize 1000',
      },
    });
    expect(await global(s, 'textsize')).toBe('1000');
    expect(await global(s, 'tranchained')).toBe('1');
    expect((await rejection(s.runSql('create table #q ("a b" int)'))).code).toBe('ESERVER');
    expect(await printed(s, "declare @n int if @n = null print 'equal' else print 'not'")).toEqual([
      'not',
    ]);
  });

  it('runs a request longer than a packet', async () => {
    const s = await session(AS_TEST_USER);
    const long = `-- ${'x'.repeat(10_000)}\nprint 'made it'`;
    expect(await printed(s, long)).toEqual(['made it']);
  });

  it('loginMessages: the login’s and the setup’s messages, in order', async () => {
    const conn = await connected({
      ...AS_TEST_USER,
      database,
      session: { init: "print 'init ran'" },
    });
    const numbers = conn.loginMessages.map((m) => m.number);
    // The login's 5704 (charset), 5701 (database) and 5703 (language),
    // then the setup's `use` (5701) and init's print.
    expect(numbers).toEqual(expect.arrayContaining([5701, 5703, 5704]));
    expect(numbers.lastIndexOf(5701)).toBeGreaterThan(numbers.indexOf(5703));
    expect(conn.loginMessages.at(-1)?.message).toBe('init ran');
  });

  it('an unknown language: the login succeeds, with 4017 in loginMessages', async () => {
    const conn = await connected({ ...AS_TEST_USER, language: 'klingon' });
    const fallback = conn.loginMessages.find((m) => m.number === 4017);
    expect(fallback?.message).toMatch(/klingon/);
    expect((await conn.query('select @@language l')).rows[0]).toEqual({ l: 'us_english' });
  });

  it('a packet size the server refuses: ELOGIN 4002, with 4024’s reason in the message (#94)', async () => {
    const error = await connect({ ...AS_TEST_USER, packetSize: 65_000 }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ code: 'ELOGIN', number: 4002 });
    expect((error as Error).message).toMatch(/^Login failed: The packet size \(65000\)/);
    expect((error as ServerError).messages.map((m) => m.number)).toEqual([4024, 4002]);
  });

  it('a wrong password: ELOGIN with server message 4002', async () => {
    const error = await rejection(connect({ ...AS_TEST_USER, password: `${password}-wrong` }));
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ code: 'ELOGIN', number: 4002, message: 'Login failed.' });
  });

  it('a database that does not exist: the server error 911', async () => {
    const error = await rejection(connect({ ...AS_TEST_USER, database: 'no_such_db' }));
    expect(error).toMatchObject({ code: 'ESERVER', number: 911 });
  });

  it('a closed port: ECONNECT within the connect timeout', async () => {
    const listener = createServer();
    await new Promise<void>((resolve) => listener.listen(0, host, resolve));
    const { port: closed } = listener.address() as { port: number };
    await new Promise((resolve) => listener.close(resolve));
    const started = Date.now();
    const error = await rejection(
      connect({ ...AS_TEST_USER, port: closed, connectTimeoutMs: 5000 }),
    );
    expect(error.code).toBe('ECONNECT');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('close() makes the server end the session', async () => {
    const watcher = await session(AS_TEST_USER);
    const conn = await connect(AS_TEST_USER);
    const listed = async (): Promise<boolean> => {
      const sql = `if exists (select 1 from master..sysprocesses where spid = ${conn.spid}) print 'listed' else print 'gone'`;
      return (await printed(watcher, sql))[0] === 'listed';
    };
    expect(await listed()).toBe(true);
    await conn.close();
    expect(conn.state).toBe('closed');
    let gone = false;
    for (let tries = 0; tries < 20 && !gone; tries++) {
      gone = !(await listed());
      if (!gone) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(gone).toBe(true);
  });

  it("a killed session emits 'close' with ECLOSED", async () => {
    const victim = await connect(AS_TEST_USER);
    const closed = new Promise((resolve) => victim.once('close', resolve));
    const sa = await session(AS_SA);
    await sa.runSql(`kill ${victim.spid}`);
    // The server just closes the connection: no message comes first.
    expect(await closed).toMatchObject({ code: 'ECLOSED' });
    expect(victim.state).toBe('closed');
  });

  it('close() settles when the network goes silent', async () => {
    // A TCP connection to the server through the socket hook, which stops
    // passing bytes either way when `cut`, without closing anything: what a
    // dropped VPN or a sleeping laptop looks like to the client.
    let cut = false;
    const socket = async (): Promise<Duplex> => {
      const tcp = createConnection({ host, port });
      await once(tcp, 'connect');
      const link = new Duplex({
        read() {},
        write(chunk, _encoding, callback) {
          if (!cut) tcp.write(chunk);
          callback();
        },
        final(callback) {
          if (!cut) tcp.end();
          callback();
        },
        destroy(error, callback) {
          tcp.destroy();
          callback(error);
        },
      });
      tcp.on('data', (chunk) => cut || link.push(chunk));
      tcp.on('end', () => cut || link.push(null));
      tcp.on('error', (error) => link.destroy(error));
      return link;
    };
    // Not in `open`: afterEach's close() would wait on it too.
    const conn = await connect({ ...AS_TEST_USER, socket });
    onTestFinished(() => conn.destroy());
    cut = true;
    const outcome = await Promise.race([
      conn.close().then(() => 'closed'),
      new Promise((resolve) => setTimeout(resolve, 10_000, 'close() still pending after 10 s')),
    ]);
    expect(outcome).toBe('closed');
    expect(conn.state).toBe('closed');
  });
});
