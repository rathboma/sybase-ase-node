// The TLS test endpoint (ASE_TLS_PORT: the docker ASE 15.7 server's SSL
// listener, docker/tls/) and what ASE does over TLS, docs/protocol/01 §8.
// The driver's `tls` option comes with #37; until then these tests reach
// the listener through the `socket` hook, as a caller could today.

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
  await Promise.all(connections.splice(0).map((c) => c.close()));
});

async function opened(options: ConnectionOptions = {}): Promise<TLSSocket> {
  const socket = await handshake(options);
  sockets.push(socket);
  return socket;
}

/** Login options that go through TLS, with `tls` added to the handshake's. */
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

  it("logs in and queries over TLS; the certificate's CN is the server name", async () => {
    const conn = await connect(overTls(NO_EMPTY_FRAGMENTS));
    connections.push(conn);
    const { rows } = await conn.query<{ name: string; db: string }>(
      'select @@servername as name, db_name() as db',
    );
    expect(rows).toEqual([{ name: expect.any(String), db: database }]);
    // ASE refuses to load a certificate whose CN isn't its name.
    const socket = await opened();
    expect(socket.getPeerCertificate().subject.CN).toBe(rows[0]?.name);
  });

  it('fails a plaintext login to the TLS port fast', async () => {
    const started = Date.now();
    const error = await rejection(
      connect({ host, port: tlsPort, user, password, connectTimeoutMs: 10_000 }),
    );
    expect(error).toBeInstanceOf(AseError);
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
    if ((await opened()).getProtocol() !== 'TLSv1') skip('the server speaks TLS 1.1 or later');
    const error = await rejection(handshake({ minVersion: undefined, ciphers: undefined }));
    expect(error.code).toBe('ERR_SSL_UNSUPPORTED_PROTOCOL');
  });

  it('rejects the login over TLS 1.0 when OpenSSL inserts empty fragments', async ({ skip }) => {
    if ((await opened()).getProtocol() !== 'TLSv1') skip('the server speaks TLS 1.1 or later');
    // ASE answers the login with an empty response and logs "Type 'f' not
    // allowed before login" (error 1621).
    const error = await rejection(connect(overTls({})));
    expect(error).toBeInstanceOf(AseError);
    expect((error as AseError).code).toBe('EPROTOCOL');
  });
});
