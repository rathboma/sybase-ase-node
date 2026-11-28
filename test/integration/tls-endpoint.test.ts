// The TLS test endpoint (ASE_TLS_PORT: the docker ASE 15.7 server's SSL
// listener, docker/tls/) and what ASE does over TLS, docs/protocol/01 §8.
// The driver's `tls` option comes with #37; until then these tests reach
// the listener through the `socket` hook, as a caller could today, and pin
// what that option has to do.

import { constants } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Duplex } from 'node:stream';
import { type ConnectionOptions, type TLSSocket, connect as tlsConnect } from 'node:tls';
import { afterEach, expect, it } from 'vitest';
import type { ConnectOptions } from '../../src/config.ts';
import { type Connection, connect } from '../../src/connection.ts';
import { AseError } from '../../src/errors.ts';
import { describeTls, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;
const tlsPort = serverConfig.tlsPort ?? 0;
const ca = (): Buffer => readFileSync(serverConfig.tlsCa);
const wrongCa = (): Buffer =>
  readFileSync(new URL('../../docker/tls/wrong-ca.crt', import.meta.url));

/**
 * What Node needs to talk to a server that speaks only TLS 1.0, as ASE 15.7
 * does: OpenSSL 3 refuses TLS below 1.2 at its default security level.
 */
const LEGACY_TLS: ConnectionOptions = { minVersion: 'TLSv1', ciphers: 'DEFAULT@SECLEVEL=0' };

/**
 * Over TLS 1.0 with a CBC cipher, OpenSSL sends an empty record before each
 * record (its BEAST countermeasure); ASE 15.7 then misreads the login.
 */
const NO_EMPTY_FRAGMENTS: ConnectionOptions = {
  secureOptions: constants.SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS,
};

/** SQL text of `bytes` bytes that selects its own length as `n`: several packets when long. */
function longSql(bytes: number): string {
  const head = "select datalength('";
  const tail = "') as n";
  return `${head}${'y'.repeat(bytes - head.length - tail.length)}${tail}`;
}
const LONG_SQL_BYTES = 10_000; // five packets of the 2048 bytes ASE 15.7 negotiates

/** A TLS connection to the endpoint, once its handshake is done. */
function handshake(options: ConnectionOptions = {}): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host, port: tlsPort, ca: ca(), ...LEGACY_TLS, ...options });
    socket.once('secureConnect', () => {
      socket.off('error', reject);
      resolve(socket);
    });
    socket.once('error', reject);
  });
}

/**
 * `socket` as a stream that writes each chunk the transport writes (one
 * packet) as a TLS record of its own: Node merges writes queued while one
 * is in progress, corked ones included, into one record, and ASE leaves the
 * packets after a record's first unread until more bytes arrive (01 §8.2).
 * And Nagle off, as the transport does for TCP.
 */
function onePacketPerRecord(socket: TLSSocket): Duplex {
  socket.setNoDelay(true);
  const stream = new Duplex({
    write(chunk: Buffer, _encoding, done) {
      socket.write(chunk, done);
    },
    read() {
      socket.resume();
    },
    final(done) {
      socket.end(done);
    },
    destroy(error, done) {
      socket.destroy(error ?? undefined);
      done(error);
    },
  });
  socket.on('data', (data: Buffer) => {
    if (!stream.push(data)) socket.pause();
  });
  socket.once('end', () => stream.push(null));
  socket.once('error', (error) => stream.destroy(error));
  return stream;
}

/** Why `promise` rejected; fails the test if it didn't. */
async function rejection(promise: Promise<unknown>): Promise<Error & { code?: string }> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error & { code?: string };
}

const sockets: TLSSocket[] = [];
const connections: Connection[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(connections.splice(0).map((c) => c.close().catch(() => undefined)));
});

async function opened(options: ConnectionOptions = {}): Promise<TLSSocket> {
  const socket = await handshake(options);
  socket.on('error', () => undefined); // a late reset; the socket is destroyed after the test
  sockets.push(socket);
  return socket;
}

async function connected(options: ConnectOptions): Promise<Connection> {
  const conn = await connect(options);
  connections.push(conn);
  return conn;
}

/** Login options that go through TLS, with `tls` added to the handshake's. */
function overTls(tls: ConnectionOptions, wrap?: (socket: TLSSocket) => Duplex): ConnectOptions {
  return {
    host,
    port: tlsPort,
    user,
    password,
    database,
    connectTimeoutMs: 10_000,
    socket: async () => {
      const socket = await handshake(tls);
      return wrap === undefined ? socket : wrap(socket);
    },
  };
}

/** Skips the test unless the endpoint negotiates TLS 1.0, which these facts are about. */
async function skipUnlessTls10(skip: (note: string) => void): Promise<void> {
  if ((await opened()).getProtocol() !== 'TLSv1') skip('the server speaks TLS 1.1 or later');
}

describeTls('TLS endpoint, live', () => {
  it('completes a handshake that validates against the test CA', async () => {
    const socket = await opened();
    expect(socket.authorized).toBe(true);
    expect(socket.getPeerCertificate().issuer.CN).toBe('sybase-ase-node test CA');
  });

  it('fails the handshake against another CA', async () => {
    const error = await rejection(handshake({ ca: wrongCa() }));
    expect(error.code).toBe('UNABLE_TO_VERIFY_LEAF_SIGNATURE');
  });

  it('fails the handshake for a host name the certificate does not name', async () => {
    const error = await rejection(handshake({ servername: 'wrong.example' }));
    expect(error.code).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
  });

  it('connects without validation when rejectUnauthorized is false', async () => {
    const socket = await opened({ ca: wrongCa(), rejectUnauthorized: false });
    expect(socket.authorized).toBe(false);
  });

  it('logs in and runs requests of one packet and of several over TLS', async () => {
    const conn = await connected(overTls(NO_EMPTY_FRAGMENTS, onePacketPerRecord));
    const { rows } = await conn.query('select db_name() as db');
    expect(rows).toEqual([{ db: database }]);
    const long = await conn.query(longSql(LONG_SQL_BYTES));
    expect(long.rows).toEqual([{ n: LONG_SQL_BYTES - "select datalength('') as n".length }]);
  });

  it('fails a plaintext login to the TLS port fast', async () => {
    const started = Date.now();
    const error = await rejection(
      connect({ host, port: tlsPort, user, password, connectTimeoutMs: 10_000 }),
    );
    // ASE answers with a TLS alert and closes: EPROTOCOL when the alert is
    // read first, ESOCKET when the reset (the login was left unread) wins.
    expect(error).toBeInstanceOf(AseError);
    expect(['EPROTOCOL', 'ESOCKET']).toContain(error.code);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("fails a TLS handshake to the plain port fast (Node's ClientHello is a whole TDS packet)", async () => {
    const started = Date.now();
    const error = await rejection(
      new Promise((resolve, reject) => {
        const socket = tlsConnect({ host, port, rejectUnauthorized: false });
        socket.once('secureConnect', () => resolve(socket.destroy()));
        socket.once('error', reject);
      }),
    );
    expect(error.code).toBe('ERR_SSL_WRONG_VERSION_NUMBER');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  // What a TLS 1.0-only server (ASE 15.7, 16.0 SP02) means for #37.

  it("refuses Node's default TLS versions when it speaks only TLS 1.0", async ({ skip }) => {
    await skipUnlessTls10(skip);
    const error = await rejection(handshake({ minVersion: undefined, ciphers: undefined }));
    expect(error.code).toBe('ERR_SSL_UNSUPPORTED_PROTOCOL');
  });

  it('rejects the login over TLS 1.0 when OpenSSL inserts empty fragments', async ({ skip }) => {
    await skipUnlessTls10(skip);
    // ASE answers the login with an empty response and logs "Type 'f' not
    // allowed before login" (error 1621). Not every time: how the records
    // fall into the server's reads decides (1 login in 200 got through one
    // after another, 2 in 5 once under load). One failure is the point.
    let failure: unknown;
    for (let i = 0; i < 10 && failure === undefined; i++) {
      const conn = await connect(overTls({})).catch((error: unknown) => {
        failure = error;
      });
      await conn?.close();
    }
    expect(failure).toBeInstanceOf(AseError);
    expect((failure as AseError).code).toBe('EPROTOCOL');
  });

  it('answers no request whose packets share a TLS record', async ({ skip }) => {
    await skipUnlessTls10(skip);
    // The bare TLS socket: the transport writes a message's packets corked,
    // so Node sends them in one record. ASE reads the first packet and waits
    // for more bytes while the rest sits in its TLS buffer.
    const conn = await connected(overTls(NO_EMPTY_FRAGMENTS));
    expect((await conn.query('select 1 as n')).rows).toEqual([{ n: 1 }]);
    const error = await rejection(
      conn.query(longSql(LONG_SQL_BYTES), undefined, { timeoutMs: 2000 }),
    );
    expect((error as AseError).code).toBe('ETIMEOUT');
  });
});
