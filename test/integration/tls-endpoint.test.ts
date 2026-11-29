// The TLS test endpoint (ASE_TLS_PORT: the docker ASE 15.7 server's SSL
// listener, docker/tls/) and what ASE does over TLS, docs/protocol/01 §8.2.
// These hand Node's own TLS sockets to the driver through the `socket` hook,
// past the `tls` option (tls.test.ts), to pin why that option does what it
// does: each fact here is something it works around.

import { constants } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type ConnectionOptions, type TLSSocket, connect as tlsConnect } from 'node:tls';
import { afterEach, expect, it } from 'vitest';
import type { ConnectOptions } from '../../src/config.ts';
import { type Connection, connect } from '../../src/connection.ts';
import { AseError } from '../../src/errors.ts';
import { describeTls, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;
const tlsPort = serverConfig.tlsPort ?? 0;
const ca = (): Buffer => readFileSync(serverConfig.tlsCa);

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

/** Login options for a TLS socket of our own, with `tls` added to the handshake's. */
function overTls(tls: ConnectionOptions): ConnectOptions {
  return {
    host,
    port: tlsPort,
    user,
    password,
    database,
    connectTimeoutMs: 10_000,
    socket: () => handshake(tls),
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

  // What a TLS 1.0-only server (ASE 15.7, 16.0 SP02) means for the driver.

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
    // for more bytes while the rest sits in its TLS buffer. The `tls` option
    // sends a record per packet (recordPerWrite).
    const conn = await connected(overTls(NO_EMPTY_FRAGMENTS));
    expect((await conn.query('select 1 as n')).rows).toEqual([{ n: 1 }]);
    const error = await rejection(
      conn.query(longSql(LONG_SQL_BYTES), undefined, { timeoutMs: 2000 }),
    );
    expect((error as AseError).code).toBe('ETIMEOUT');
  });
});
