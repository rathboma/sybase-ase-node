// TLS from the first byte (docs/protocol/01 §8), against TLS servers in this
// process with the test certificates in docker/tls/: the handshake, its
// failures as ETLS, the stream that sends a TLS record per write, and a
// login over it. No ASE needed.

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import {
  createServer as createTcpServer,
  type Server,
  type Socket,
  connect as tcpConnect,
} from 'node:net';
import { Duplex } from 'node:stream';
import { createServer as createTlsServer, type TLSSocket, type TlsOptions } from 'node:tls';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect } from '../../../src/connection.ts';
import { AseError } from '../../../src/errors.ts';
import { PacketType } from '../../../src/protocol/packet.ts';
import { TokenCode } from '../../../src/protocol/tokens/index.ts';
import { LoginStatus } from '../../../src/protocol/tokens/loginack.ts';
import { openStream } from '../../../src/transport/socket.ts';
import { recordPerWrite } from '../../../src/transport/tls.ts';
import { FakeServer, type Script, serverMessage } from '../../helpers/fake-server.ts';
import { doneBytes, loginAckBytes } from '../../helpers/tokens.ts';

const certs = (name: string): Buffer =>
  readFileSync(new URL(`../../../docker/tls/${name}`, import.meta.url));
/** The test server's certificate and its encrypted key, as ASE loads them. */
const SERVER_PEM = certs('DKSYBASE.crt');
const SERVER_KEY_PASSWORD = 'ase_tls_test_pw';
const CA = certs('ca.crt');
const WRONG_CA = certs('wrong-ca.crt');
/** A server DB_TEST's certificate with no SANs, as ASE certificates usually are. */
const CN_ONLY_PEM = certs('cn-only.crt');

const servers: Server[] = [];
/** Every connection the servers accepted: destroyed after each test, or close() would wait for them. */
const accepted: Socket[] = [];

afterEach(async () => {
  for (const socket of accepted.splice(0)) socket.destroy();
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

async function listen(server: Server): Promise<number> {
  servers.push(server);
  server.on('connection', (socket: Socket) => accepted.push(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

interface TlsServer {
  readonly port: number;
  /** The SNI each connection sent, `false` for none. */
  readonly servernames: (string | false | null)[];
}

/**
 * A TLS server with the test certificate (or `pem`'s); `onSecure` gets each
 * connection once secure.
 */
async function tlsServer(
  onSecure: (socket: TLSSocket) => void = (socket) => socket.pipe(socket),
  options: TlsOptions = {},
  pem: Buffer = SERVER_PEM,
): Promise<TlsServer> {
  const servernames: (string | false | null)[] = [];
  const server = createTlsServer(
    { cert: pem, key: pem, passphrase: SERVER_KEY_PASSWORD, ...options },
    (socket) => {
      servernames.push(socket.servername);
      socket.on('error', () => undefined);
      onSecure(socket);
    },
  );
  // A client that gives up mid-handshake.
  server.on('tlsClientError', () => undefined);
  return { port: await listen(server), servernames };
}

function target(port: number, host = '127.0.0.1'): Parameters<typeof openStream>[0] {
  return { host, port, signal: new AbortController().signal };
}

/** Writes `data` and resolves with as many bytes coming back. */
async function roundTrip(stream: Duplex, data: Buffer): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  const done = new Promise<void>((resolve) => {
    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      length += chunk.length;
      if (length >= data.length) resolve();
    });
  });
  stream.write(data);
  await done;
  return Buffer.concat(chunks);
}

async function rejection(promise: Promise<unknown>): Promise<AseError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(AseError);
  return error as AseError;
}

describe('openStream with tls', () => {
  it('runs the handshake over TCP, validating the certificate against ca', async () => {
    const server = await tlsServer();
    const stream = await openStream(target(server.port), undefined, undefined, { ca: CA });
    expect((await roundTrip(stream, Buffer.from('ping'))).toString()).toBe('ping');
    stream.destroy();
  });

  it('sends the host as SNI, unless it is an IP address; servername wins over both', async () => {
    const server = await tlsServer();
    for (const [host, tls] of [
      ['localhost', { ca: CA }],
      ['127.0.0.1', { ca: CA }],
      ['127.0.0.1', { ca: CA, servername: 'dksybase' }],
    ] as const) {
      const stream = await openStream(target(server.port, host), undefined, undefined, tls);
      await roundTrip(stream, Buffer.from('x'));
      stream.destroy();
    }
    expect(server.servernames).toEqual(['localhost', false, 'dksybase']);
  });

  it("runs over the socket hook's stream", async () => {
    const server = await tlsServer();
    const hook = (): Promise<Duplex> =>
      new Promise((resolve, reject) => {
        const socket = tcpConnect({ host: '127.0.0.1', port: server.port });
        socket.once('connect', () => resolve(socket));
        socket.once('error', reject);
      });
    // The certificate is checked against `host` all the same.
    const stream = await openStream(target(server.port, 'localhost'), hook, undefined, { ca: CA });
    expect((await roundTrip(stream, Buffer.from('tunnelled'))).toString()).toBe('tunnelled');
    stream.destroy();
    const wrong = rejection(
      openStream(target(server.port, 'other.example'), hook, undefined, { ca: CA }),
    );
    expect(await wrong).toMatchObject({
      code: 'ETLS',
      cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' },
    });
  });

  it('fails with ETLS against a CA that did not sign the certificate, saying to pass the one that did', async () => {
    const server = await tlsServer();
    const error = await rejection(
      openStream(target(server.port), undefined, undefined, { ca: WRONG_CA }),
    );
    expect(error.code).toBe('ETLS');
    // Node's own words in between (Node 24 adds a word on --use-system-ca).
    expect(error.message).toMatch(
      new RegExp(
        `^the TLS handshake with 127\\.0\\.0\\.1:${server.port} failed: unable to verify the first certificate`,
      ),
    );
    expect(error.message).toMatch(
      /\. Pass the CA certificate that signed the server's as tls\.ca$/,
    );
    expect(error.cause).toMatchObject({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
  });

  it('connects to any certificate with rejectUnauthorized: false', async () => {
    const server = await tlsServer();
    const stream = await openStream(target(server.port), undefined, undefined, {
      ca: WRONG_CA,
      rejectUnauthorized: false,
    });
    expect((await roundTrip(stream, Buffer.from('ok'))).toString()).toBe('ok');
    stream.destroy();
  });

  it("fails with ETLS when a certificate with no SANs doesn't name the host, naming the server it does", async () => {
    const server = await tlsServer(undefined, {}, CN_ONLY_PEM);
    const error = await rejection(
      openStream(target(server.port), undefined, undefined, { ca: CA }),
    );
    expect(error.code).toBe('ETLS');
    expect(error.message).toMatch(
      /ASE certificates name the server, not its host: if DB_TEST is the server you meant, pass tls: \{ servername: 'DB_TEST' \}$/,
    );
    // Which works: with no DNS name in its SANs, Node checks the CN.
    const stream = await openStream(target(server.port), undefined, undefined, {
      ca: CA,
      servername: 'DB_TEST',
    });
    expect((await roundTrip(stream, Buffer.from('named'))).toString()).toBe('named');
    stream.destroy();
  });

  it('suggests no servername when the certificate has DNS names: Node never checks its CN then', async () => {
    const server = await tlsServer();
    const error = await rejection(
      openStream(target(server.port), undefined, undefined, { ca: CA, servername: 'db.example' }),
    );
    expect(error.code).toBe('ETLS');
    expect(error.message).toMatch(
      /Host: db\.example\. is not in the cert's altnames: DNS:localhost/,
    );
    expect(error.message).not.toMatch(/servername/);
  });

  it('talks to a server that speaks only TLS 1.0 when told to, and says how when not', async () => {
    const tls10 = {
      minVersion: 'TLSv1',
      maxVersion: 'TLSv1',
      ciphers: 'DEFAULT@SECLEVEL=0',
    } as const;
    const server = await tlsServer(undefined, tls10);
    const error = await rejection(
      openStream(target(server.port), undefined, undefined, { ca: CA }),
    );
    expect(error.code).toBe('ETLS');
    expect(error.message).toMatch(
      /The server may speak only TLS 1\.0, as ASE 15\.7 and 16\.0 SP02 do; allow it with tls: \{ minVersion: 'TLSv1', ciphers: 'DEFAULT@SECLEVEL=0' \}$/,
    );
    const legacy = { ca: CA, minVersion: 'TLSv1', ciphers: 'DEFAULT@SECLEVEL=0' } as const;
    const stream = await openStream(target(server.port), undefined, undefined, legacy);
    expect((await roundTrip(stream, Buffer.from('old'))).toString()).toBe('old');
    stream.destroy();
  });

  it("fails with ETLS when the server doesn't answer in TLS, asking if the port is right", async () => {
    // As ASE's plain port does: an empty TDS packet, then the end.
    const port = await listen(
      createTcpServer((socket) => {
        socket.once('data', () => socket.end(Buffer.from([0, 1, 0, 8, 0, 0, 0, 0])));
      }),
    );
    const error = await rejection(openStream(target(port), undefined, undefined, { ca: CA }));
    expect(error.code).toBe('ETLS');
    expect(error.message).toMatch(/: is \d+ its SSL port\?$/);
  });

  it('fails with ETLS when the server closes the connection during the handshake', async () => {
    const port = await listen(createTcpServer((socket) => socket.destroy()));
    const error = await rejection(openStream(target(port), undefined, undefined, { ca: CA }));
    expect(error.code).toBe('ETLS');
  });

  it('stops the handshake when the signal aborts, closing the connection', async () => {
    let closed: () => void = () => undefined;
    const serverSawClose = new Promise<void>((resolve) => {
      closed = resolve;
    });
    // Takes the ClientHello and never answers.
    const port = await listen(
      createTcpServer((socket) => {
        socket.resume();
        socket.on('close', closed);
      }),
    );
    const controller = new AbortController();
    const opening = openStream(
      { host: '127.0.0.1', port, signal: controller.signal },
      undefined,
      undefined,
      {
        ca: CA,
      },
    );
    setTimeout(() => controller.abort(new Error('gave up')), 50);
    await expect(opening).rejects.toThrow('gave up');
    await serverSawClose;
  });

  it('fails with ETLS for options OpenSSL cannot use, closing the connection', async () => {
    let closed: () => void = () => undefined;
    const serverSawClose = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const port = await listen(createTcpServer((socket) => socket.on('close', closed)));
    const tls = { cert: SERVER_PEM, key: SERVER_PEM, passphrase: 'wrong' };
    const error = await rejection(openStream(target(port), undefined, undefined, tls));
    expect(error.code).toBe('ETLS');
    expect(error.message).toBe("the tls options can't be used: bad decrypt");
    await serverSawClose;
  });

  it("turns Nagle off on the socket hook's socket: a packet per record would wait on delayed ACKs", async () => {
    const server = await tlsServer();
    const socket = tcpConnect({ host: '127.0.0.1', port: server.port });
    await new Promise((resolve) => socket.once('connect', resolve));
    const setNoDelay = vi.spyOn(socket, 'setNoDelay');
    const stream = await openStream(
      target(server.port, 'localhost'),
      () => Promise.resolve(socket),
      undefined,
      {
        ca: CA,
      },
    );
    expect(setNoDelay).toHaveBeenCalledWith(true);
    stream.destroy();
  });

  it('runs over a hook stream that is not a socket (an SSH channel, say)', async () => {
    const server = await tlsServer();
    const hook = async (): Promise<Duplex> => {
      const socket = tcpConnect({ host: '127.0.0.1', port: server.port });
      await new Promise((resolve) => socket.once('connect', resolve));
      // Bytes in and out, and nothing else of a socket's.
      const channel = new Duplex({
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
        if (!channel.push(data)) socket.pause();
      });
      socket.on('end', () => channel.push(null));
      return channel;
    };
    const stream = await openStream(target(server.port, 'localhost'), hook, undefined, { ca: CA });
    const big = Buffer.alloc(200_000, 0x61);
    expect(await roundTrip(stream, big)).toEqual(big);
    stream.destroy();
  });
});

/** Stands in for a TLSSocket: records writes and holds each one's callback until `complete()`. */
class FakeTlsSocket extends EventEmitter {
  readonly writes: Buffer[] = [];
  private readonly callbacks: (() => void)[] = [];
  paused = false;
  ended = false;
  destroyed = false;

  write(chunk: Buffer, callback: () => void): boolean {
    this.writes.push(chunk);
    this.callbacks.push(callback);
    return true;
  }

  /** The oldest write has gone. */
  complete(): void {
    this.callbacks.shift()?.();
  }

  pause(): this {
    this.paused = true;
    return this;
  }

  resume(): this {
    this.paused = false;
    return this;
  }

  end(): this {
    this.ended = true;
    return this;
  }

  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function wrapped(): { socket: FakeTlsSocket; stream: Duplex } {
  const socket = new FakeTlsSocket();
  return { socket, stream: recordPerWrite(socket as unknown as TLSSocket) };
}

describe('recordPerWrite', () => {
  it('hands each write to the socket alone, once the one before it has gone, corked or not', async () => {
    const { socket, stream } = wrapped();
    const packets = [Buffer.from('a'), Buffer.from('b'), Buffer.from('c')];
    stream.cork();
    for (const packet of packets) stream.write(packet);
    stream.uncork();
    await tick();
    expect(socket.writes).toEqual([packets[0]]);
    socket.complete();
    await tick();
    expect(socket.writes).toEqual(packets.slice(0, 2));
    socket.complete();
    await tick();
    expect(socket.writes).toEqual(packets);
  });

  it('passes the reads through, and pauses the socket while they wait to be read', async () => {
    const { socket, stream } = wrapped();
    stream.pause();
    const big = Buffer.alloc(64 * 1024);
    socket.emit('data', big);
    expect(socket.paused).toBe(true);
    const read: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => read.push(chunk));
    stream.resume();
    await tick();
    expect(Buffer.concat(read)).toEqual(big);
    expect(socket.paused).toBe(false);
  });

  it('ends once what came before the end is read, even when the socket closes right after', async () => {
    const { socket, stream } = wrapped();
    const events: string[] = [];
    stream.on('data', (chunk: Buffer) => events.push(`data ${chunk.toString()}`));
    stream.on('end', () => events.push('end'));
    stream.on('close', () => events.push('close'));
    socket.emit('data', Buffer.from('last'));
    socket.emit('end');
    socket.emit('close');
    await tick();
    expect(events.slice(0, 2)).toEqual(['data last', 'end']);
  });

  it("closes when the socket closes without an end, and fails with the socket's error", async () => {
    const closed = wrapped();
    const closeSeen = new Promise((resolve) => closed.stream.once('close', resolve));
    closed.socket.emit('close');
    await closeSeen;

    const failed = wrapped();
    const reset = new Error('read ECONNRESET');
    const errorSeen = new Promise((resolve) => failed.stream.once('error', resolve));
    failed.socket.emit('error', reset);
    expect(await errorSeen).toBe(reset);
  });

  it('ends and destroys the socket with itself', async () => {
    const { socket, stream } = wrapped();
    stream.end();
    await tick();
    expect(socket.ended).toBe(true);
    stream.destroy();
    expect(socket.destroyed).toBe(true);
  });
});

/** Logs in, answers every other request with a DONE, and logs out; as ASE would, roughly. */
const LOGIN_SCRIPT: Script = (message) => {
  if (message.type === PacketType.LOGIN) {
    return { packets: serverMessage([loginAckBytes('le', LoginStatus.SUCCEED), doneBytes('le')]) };
  }
  if (message.payload[0] === TokenCode.LOGOUT) {
    return { packets: serverMessage([doneBytes('le')]), close: true };
  }
  return { packets: serverMessage([doneBytes('le')]) };
};

describe('connect() with tls', () => {
  it('logs in and sends requests of one packet and of several, over TLS', async () => {
    const fakes: FakeServer[] = [];
    const server = await tlsServer((socket) => {
      const fake = new FakeServer(LOGIN_SCRIPT);
      fakes.push(fake);
      socket.on('data', (data: Buffer) => fake.stream.write(data));
      fake.stream.on('data', (data: Buffer) => socket.write(data));
      fake.stream.on('end', () => socket.end());
    });
    const conn = await connect({
      host: 'localhost',
      port: server.port,
      user: 'u',
      password: 'p',
      tls: { ca: CA },
    });
    const sql = `select '${'y'.repeat(2000)}'`;
    await conn.query(sql);
    await conn.close();
    const [fake] = fakes;
    // Login, setup, the query, logout: each reassembled whole.
    expect(fake?.received.map((m) => m.type)).toEqual([
      PacketType.LOGIN,
      PacketType.NORMAL,
      PacketType.NORMAL,
      PacketType.NORMAL,
    ]);
    const query = fake?.received[2];
    expect(query?.packetLengths.length).toBeGreaterThan(1); // 512-byte packets: no packet size was negotiated
    expect(query?.payload.toString('latin1')).toContain(sql);
  });

  it('fails with ETLS when a TLS 1.3 server refuses the client certificate after the handshake', async () => {
    // TLS 1.3 finishes the client's handshake before the server checks its
    // certificate, so the refusal is an alert on the established connection.
    const server = await tlsServer(() => undefined, {
      requestCert: true,
      rejectUnauthorized: true,
      ca: CA,
      minVersion: 'TLSv1.3',
    });
    const error = await rejection(
      connect({ host: 'localhost', port: server.port, user: 'u', password: 'p', tls: { ca: CA } }),
    );
    expect(error.code).toBe('ETLS');
    expect(error.message).toBe('TLS failed: tlsv13 alert certificate required');
  });

  it('fails with ETLS, not a TDS error, when a plaintext login gets a TLS alert', async () => {
    for (const ending of ['end', 'reset'] as const) {
      const port = await listen(
        createTcpServer((socket) => {
          socket.once('data', () => {
            // ASE's SSL port, answering a TDS login (01 §8.2).
            socket.write(Buffer.from([0x15, 0x03, 0x01, 0x00, 0x02, 0x02, 0x00]), () => {
              if (ending === 'end') socket.end();
              else socket.resetAndDestroy();
            });
          });
        }),
      );
      const error = await rejection(connect({ host: '127.0.0.1', port, user: 'u', password: 'p' }));
      if (ending === 'reset' && error.code === 'ESOCKET') {
        // Windows drops the unread alert when the reset arrives: a reset
        // before any byte, which may be a TLS port (next test).
        expect(process.platform).toBe('win32');
        expect(error.message).toMatch(/if this is one, connect with the tls option$/);
        continue;
      }
      expect(error.code).toBe('ETLS');
      expect(error.message).toBe(
        'the server answered with a TLS alert: the port speaks TLS, so connect with the tls option',
      );
    }
  });

  it('says a TLS port may be why, when a plaintext login is reset before any answer', async () => {
    const port = await listen(
      createTcpServer((socket) => socket.once('data', () => socket.resetAndDestroy())),
    );
    const error = await rejection(connect({ host: '127.0.0.1', port, user: 'u', password: 'p' }));
    expect(error.code).toBe('ESOCKET');
    expect(error.message).toMatch(
      /^the connection failed: (read|write) ECONNRESET\. A TLS port resets a plaintext login: if this is one, connect with the tls option$/,
    );
  });
});
