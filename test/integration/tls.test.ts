// The `tls` option against the live TLS endpoint (ASE_TLS_PORT, docker/tls/,
// docs/protocol/01 §8): login and requests with the certificate validated,
// the failures as ETLS, TLS over the socket hook, and the parts of a
// session TLS could break: requests and results of many packets, a cancel,
// a streamed result read slowly.

import { readFileSync } from 'node:fs';
import { connect as tcpConnect } from 'node:net';
import { Duplex } from 'node:stream';
import { type ConnectionOptions, connect as tlsConnect } from 'node:tls';
import { afterEach, expect, it } from 'vitest';
import type { ConnectOptions } from '../../src/config.ts';
import { type Connection, connect } from '../../src/connection.ts';
import { AseError } from '../../src/errors.ts';
import { describeTls, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;
const tlsPort = serverConfig.tlsPort ?? 0;
const ca = readFileSync(serverConfig.tlsCa);
const wrongCa = readFileSync(new URL('../../docker/tls/wrong-ca.crt', import.meta.url));

/**
 * The CA, and TLS 1.0 allowed: the docker endpoint speaks nothing newer
 * (01 §8.2). A server that does still gets its newest.
 */
const TLS: ConnectionOptions = { ca, minVersion: 'TLSv1', ciphers: 'DEFAULT@SECLEVEL=0' };

function options(tls: ConnectOptions['tls'] = TLS): ConnectOptions {
  return { host, port: tlsPort, user, password, database, tls, connectTimeoutMs: 10_000 };
}

const open: Connection[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

async function connected(opts: ConnectOptions = options()): Promise<Connection> {
  const conn = await connect(opts);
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

/** SQL of `bytes` bytes that selects its own string's length as `n`. */
function longSql(bytes: number): { sql: string; length: number } {
  const head = "select datalength('";
  const tail = "') as n";
  const length = bytes - head.length - tail.length;
  return { sql: `${head}${'y'.repeat(length)}${tail}`, length };
}

describeTls('tls option, live', () => {
  it('logs in and queries with the certificate validated against the CA', async () => {
    const conn = await connected();
    const { rows } = await conn.query('select db_name() as db, @@servername as name');
    expect(rows).toEqual([{ db: database, name: expect.any(String) }]);
  });

  it('sends requests of many packets, one TLS record each (01 §8.2)', async () => {
    const conn = await connected();
    expect(conn.packetSize).toBeLessThan(10_000);
    for (const bytes of [conn.packetSize + 100, 10_000, 100_000]) {
      const { sql, length } = longSql(bytes);
      const { rows } = await conn.query(sql, undefined, { timeoutMs: 10_000 });
      expect(rows).toEqual([{ n: length }]);
    }
    // And parameters past a packet.
    const big = 'p'.repeat(10_000);
    const { rows } = await conn.query('select datalength(?) as n', [big]);
    expect(rows).toEqual([{ n: big.length }]);
  });

  it('reads results of many packets', async () => {
    const conn = await connected();
    const { rows } = await conn.query<{ v: string }>(
      "select top 2000 replicate('z', 200) as v from master..spt_values a, master..spt_values b " +
        "where a.type = 'P' and b.type = 'P'",
    );
    expect(rows.length).toBe(2000);
    expect(rows.every((row) => row.v === 'z'.repeat(200))).toBe(true);
  });

  it('streams a large result to a slow reader', async () => {
    const conn = await connected();
    let count = 0;
    const sql =
      "select top 50000 a.number as a, 'filler for the row' as f from master..spt_values a, " +
      "master..spt_values b where a.type = 'P' and b.type = 'P'";
    for await (const _ of conn.execute(sql, undefined, { highWaterMark: 100 }).rows()) {
      if (++count % 5000 === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(count).toBe(50_000);
  });

  it('cancels a request over TLS, and the connection goes on', async () => {
    const conn = await connected();
    const error = await rejection(
      conn.query("waitfor delay '00:00:05'", undefined, { timeoutMs: 300 }),
    );
    expect(error.code).toBe('ETIMEOUT');
    const { rows } = await conn.query('select 1 as n');
    expect(rows).toEqual([{ n: 1 }]);
  });

  it('encrypts the password over TLS too, when required', async () => {
    const conn = await connected({ ...options(), passwordEncryption: 'require' });
    expect(conn.state).toBe('ready');
  });

  it("runs TLS over the socket hook's stream, checking the certificate against host", async () => {
    const tunnel = (): Promise<Duplex> =>
      new Promise((resolve, reject) => {
        const socket = tcpConnect({ host, port: tlsPort });
        socket.once('connect', () => resolve(socket));
        socket.once('error', reject);
      });
    const conn = await connected({ ...options(), socket: tunnel });
    expect((await conn.query('select 1 as n')).rows).toEqual([{ n: 1 }]);
    const error = await rejection(
      connect({ ...options(), host: 'tunnel.example', socket: tunnel }),
    );
    expect(error).toMatchObject({ code: 'ETLS', cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } });
  });

  it('runs over a hook stream that is not a socket (an SSH channel, say), requests of many packets too', async () => {
    const channel = async (): Promise<Duplex> => {
      const socket = tcpConnect({ host, port: tlsPort });
      await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      socket.setNoDelay(true); // what an SSH client would do for its own socket
      const stream = new Duplex({
        write(chunk: Buffer, _encoding, done) {
          socket.write(chunk, done);
        },
        read() {
          socket.resume();
        },
        destroy(error, done) {
          socket.destroy();
          done(error);
        },
      });
      socket.on('data', (data: Buffer) => {
        if (!stream.push(data)) socket.pause();
      });
      socket.on('end', () => stream.push(null));
      socket.on('error', (error) => stream.destroy(error));
      return stream;
    };
    const conn = await connected({ ...options(), socket: channel });
    const { sql, length } = longSql(50_000);
    expect((await conn.query(sql)).rows).toEqual([{ n: length }]);
  });

  it('fails with ETLS against another CA', async () => {
    const error = await rejection(connect(options({ ...TLS, ca: wrongCa })));
    expect(error.code).toBe('ETLS');
    expect(error.cause).toMatchObject({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
  });

  it('fails with ETLS for a name the certificate does not carry', async () => {
    const error = await rejection(connect(options({ ...TLS, servername: 'wrong.example' })));
    expect(error.code).toBe('ETLS');
    expect(error.cause).toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  });

  it('connects with rejectUnauthorized: false, whatever the CA', async () => {
    const conn = await connected(options({ ...TLS, ca: wrongCa, rejectUnauthorized: false }));
    expect(conn.state).toBe('ready');
  });

  it('fails fast with ETLS for a plaintext login to the TLS port', async () => {
    const started = Date.now();
    const error = await rejection(connect(options(false)));
    expect(error.code).toBe('ETLS');
    expect(error.message).toMatch(/the port speaks TLS, so connect with the tls option/);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('fails fast with ETLS for TLS to the plain port', async () => {
    const started = Date.now();
    const error = await rejection(connect({ ...options(), port }));
    expect(error.code).toBe('ETLS');
    expect(error.message).toMatch(/is \d+ its SSL port\?/);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("says how to allow TLS 1.0 when Node's defaults meet a server that speaks only that", async ({
    skip,
  }) => {
    const protocol = await new Promise<string | null>((resolve, reject) => {
      const socket = tlsConnect({ host, port: tlsPort, ...TLS }, () => {
        resolve(socket.getProtocol());
        socket.destroy();
      });
      socket.once('error', reject);
    });
    if (protocol !== 'TLSv1') skip('the server speaks TLS 1.1 or later');
    const error = await rejection(connect(options({ ca })));
    expect(error.code).toBe('ETLS');
    expect(error.message).toMatch(/allow it with tls: \{ minVersion: 'TLSv1'/);
  });
});
