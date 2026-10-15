// The session against a scripted server (no ASE): login replayed from the
// isql, jTDS and jConnect captures, then the setup batch and the logout
// (docs/protocol/01 §6-9), and how failures surface.

import type { Duplex } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { resolveConfig } from '../../../src/config.ts';
import { AseError, ServerError } from '../../../src/errors.ts';
import type { ByteOrder } from '../../../src/protocol/bytes/byte-reader.ts';
import { capabilitiesFromToken } from '../../../src/protocol/capabilities.ts';
import { LOGIN_RECORD_LENGTH } from '../../../src/protocol/login/login-record.ts';
import { PacketType } from '../../../src/protocol/packet.ts';
import { DoneStatus } from '../../../src/protocol/tokens/done.ts';
import { EnvChangeType } from '../../../src/protocol/tokens/envchange.ts';
import { TokenCode } from '../../../src/protocol/tokens/index.ts';
import { LoginStatus } from '../../../src/protocol/tokens/loginack.ts';
import { openSession, type Session, type SessionConfig } from '../../../src/session/session.ts';
import { loadCapture } from '../../helpers/captures.ts';
import {
  type Chunking,
  type ClientMessage,
  FakeServer,
  type Reply,
  type Script,
  serverMessage,
} from '../../helpers/fake-server.ts';
import {
  doneBytes,
  eedBytes,
  envChangeBytes,
  loginAckBytes,
  parseMessage,
} from '../../helpers/tokens.ts';

function config(server: FakeServer, overrides: Partial<SessionConfig> = {}): SessionConfig {
  const base = resolveConfig({
    host: 'fake',
    user: 'ase_test',
    password: 'pw',
    socket: server.socket,
  });
  return { ...base, ...overrides };
}

/** The SQL of a LANGUAGE request: after the token byte, the u32 length and the status. */
function sqlOf(message: ClientMessage | undefined): string {
  expect(message?.payload[0]).toBe(TokenCode.LANGUAGE);
  return (message?.payload ?? Buffer.alloc(0)).subarray(6).toString('utf8');
}

const LOGIN_OK = (order: ByteOrder): Buffer[] =>
  serverMessage([
    envChangeBytes(order, EnvChangeType.CHARSET, 'utf8', 'iso_1'),
    envChangeBytes(order, EnvChangeType.DATABASE, 'master', 'master'),
    envChangeBytes(order, EnvChangeType.PACKET_SIZE, '2048'),
    loginAckBytes(order, LoginStatus.SUCCEED),
    doneBytes(order, 0, 42),
  ]);

/**
 * Answers the login with `login`, a `use` with the database change, any
 * other LANGUAGE request with a final DONE, and the logout with a DONE and
 * a close. `other` goes first: its reply wins, `null` says nothing, and
 * `undefined` leaves the message to the defaults.
 */
function script(
  order: ByteOrder,
  login: readonly Buffer[] = LOGIN_OK(order),
  other?: (message: ClientMessage, index: number) => Reply | null | undefined,
): Script {
  return (message, index) => {
    const custom = other?.(message, index);
    if (custom === null) return undefined;
    if (custom !== undefined) return custom;
    if (message.type === PacketType.LOGIN) return { packets: login };
    if (message.payload[0] === TokenCode.LOGOUT) {
      return { packets: serverMessage([doneBytes(order)]), close: true };
    }
    const use = /^use \[(.*)\]$/m.exec(sqlOf(message));
    const database = use?.[1]?.replaceAll(']]', ']');
    const tokens =
      database === undefined
        ? [doneBytes(order, DoneStatus.MORE), doneBytes(order)]
        : [
            envChangeBytes(order, EnvChangeType.DATABASE, database, 'master'),
            eedBytes(order, {
              number: 5701,
              severity: 10,
              message: `Changed database context to '${database}'.`,
            }),
            doneBytes(order),
          ];
    return { packets: serverMessage(tokens, 2048) };
  };
}

async function rejection(promise: Promise<unknown>): Promise<AseError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(AseError);
  return error as AseError;
}

describe.each<Chunking>(['packets', 'bytes'])('a login replayed from a capture, %s', (chunking) => {
  it.each([
    // CT-Lib's login response also carries a key exchange (01 §6.1).
    { file: 'isql/select1', spid: 48, charset: 'utf8', version: '16.0.3.2' },
    // jTDS's carries INFO tokens, not EED.
    { file: 'jtds/select1', spid: 119, charset: 'iso_1', version: '16.0.3.2' },
    // Big-endian.
    { file: 'jconnect/select1', spid: 139, charset: 'iso_1', version: '16.0.3.2' },
    { file: 'ase157/jconnect-select-utf8', spid: 19, charset: 'utf8', version: '15.7.0.0' },
  ])('$file', async ({ file, spid, charset, version }) => {
    const capture = loadCapture(file);
    const order = capture.byteOrder;
    const response = capture.messages.s2c[0];
    const server = new FakeServer(
      script(
        order,
        (response?.packets ?? []).map((p) => p.bytes),
      ),
      chunking,
    );
    const session = await openSession(
      config(server, { byteOrder: order, database: 'ase_node_test' }),
    );

    expect(session.state).toBe('ready');
    expect(session.spid).toBe(spid);
    expect(session.serverInfo).toEqual({ name: 'ASE', version, tdsVersion: '5.0.0.0' });
    expect(session.packetSize).toBe(2048);
    expect(session.charset).toBe(charset);
    expect(session.database).toBe('ase_node_test');
    const tokens = parseMessage([response?.payload ?? Buffer.alloc(0)], order);
    const capability = tokens.find((t) => t.type === 'CAPABILITY');
    expect(capability).toBeDefined();
    if (capability !== undefined) {
      expect(session.serverCapabilities).toEqual(capabilitiesFromToken(capability));
    }

    // The login record and CAPABILITY, in 512-byte LOGIN packets.
    const [login, setup] = server.received;
    expect(login?.type).toBe(PacketType.LOGIN);
    expect(login?.payload.length).toBe(LOGIN_RECORD_LENGTH + 3 + 2 * 16);
    expect(login?.packetLengths).toEqual([512, LOGIN_RECORD_LENGTH + 35 + 16 - 512]);
    // Then one setup batch.
    expect(setup?.type).toBe(PacketType.NORMAL);
    expect(sqlOf(setup)).toBe(
      [
        'set textsize 2147483647',
        'set quoted_identifier on',
        'set chained off',
        'set ansinull off',
        'use [ase_node_test]',
      ].join('\n'),
    );

    await session.close();
    expect(session.state).toBe('closed');
    const logout = server.received[2];
    expect(logout?.type).toBe(PacketType.NORMAL);
    expect(logout?.payload).toEqual(Buffer.from([0x71, 0x00]));
    expect(server.received).toHaveLength(3);
  });
});

describe('login', () => {
  it.each([
    { file: 'isql/encrypted-password', msg: 35 },
    { file: 'jconnect/encrypted-password', msg: 30 },
    { file: 'ase157/jconnect-encrypted-password', msg: 30 },
  ])('$file: a negotiation is refused until password encryption lands', async ({ file, msg }) => {
    const capture = loadCapture(file);
    const packets = capture.messages.s2c[0]?.packets.map((p) => p.bytes);
    const server = new FakeServer(script(capture.byteOrder, packets));
    const error = await rejection(openSession(config(server, { byteOrder: capture.byteOrder })));
    expect(error.code).toBe('ELOGIN');
    expect(error.message).toContain(`MSG ${msg}`);
    expect(server.stream.destroyed).toBe(true);
  });

  it('refused: ELOGIN with the server message (4002 for a wrong password)', async () => {
    const order = 'le';
    const refused = serverMessage([
      loginAckBytes(order, LoginStatus.FAIL),
      eedBytes(order, { number: 4002, severity: 14, message: 'Login failed.' }),
      doneBytes(order, DoneStatus.ERROR),
    ]);
    const server = new FakeServer(
      script(order, refused, () => ({ packets: refused, close: true })),
    );
    const error = await rejection(openSession(config(server)));
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({
      code: 'ELOGIN',
      number: 4002,
      severity: 14,
      message: 'Login failed.',
    });
    expect(server.stream.destroyed).toBe(true);
  });

  it('refused: the first error says why, the rest come along', async () => {
    const order = 'le';
    const refused = serverMessage([
      eedBytes(order, { number: 1640, severity: 16, message: 'requires encryption' }),
      loginAckBytes(order, LoginStatus.FAIL),
      eedBytes(order, { number: 4002, severity: 14, message: 'Login failed.' }),
      doneBytes(order, DoneStatus.ERROR),
    ]);
    const server = new FakeServer(script(order, refused));
    const error = (await rejection(openSession(config(server)))) as ServerError;
    expect(error.number).toBe(1640);
    expect(error.messages.map((m) => m.number)).toEqual([1640, 4002]);
  });

  it('succeeds despite an error-severity EED and DONE(ERROR) next to LOGINACK(SUCCEED)', async () => {
    const order = 'le';
    // An unknown language does this (01 §6.2, LIVE).
    const login = serverMessage([
      eedBytes(order, { number: 4017, severity: 16, message: 'Neither language' }),
      loginAckBytes(order, LoginStatus.SUCCEED),
      doneBytes(order, DoneStatus.ERROR, 7),
    ]);
    const session = await openSession(config(new FakeServer(script(order, login))));
    expect(session.spid).toBe(7);
    // No packet-size ENVCHANGE: it stays 512.
    expect(session.packetSize).toBe(512);
    session.destroy();
  });

  it('reads text in the server charset when it refuses utf8 (an empty new value)', async () => {
    const order = 'le';
    const login = serverMessage([
      envChangeBytes(order, EnvChangeType.CHARSET, '', 'iso_1'),
      loginAckBytes(order, LoginStatus.SUCCEED),
      doneBytes(order),
    ]);
    const session = await openSession(config(new FakeServer(script(order, login))));
    expect(session.charset).toBe('iso_1');
    session.destroy();
  });

  it('fails with ECHARSET in a charset it has no codec for', async () => {
    const order = 'le';
    const login = serverMessage([
      envChangeBytes(order, EnvChangeType.CHARSET, 'cp850', 'cp850'),
      loginAckBytes(order, LoginStatus.SUCCEED),
      doneBytes(order),
    ]);
    const error = await rejection(openSession(config(new FakeServer(script(order, login)))));
    expect(error.code).toBe('ECHARSET');
    expect(error.message).toContain('cp850');
  });

  it('fails with ECLOSED when the server hangs up instead of answering', async () => {
    const server = new FakeServer(() => ({ close: true }));
    const error = await rejection(openSession(config(server)));
    expect(error.code).toBe('ECLOSED');
  });

  it('fails with EPROTOCOL when the answer is not TDS', async () => {
    const http = Buffer.from('HTTP/1.1 400 Bad Request\r\n\r\n');
    const server = new FakeServer(() => ({ packets: [http] }));
    const error = await rejection(openSession(config(server)));
    expect(error.code).toBe('EPROTOCOL');
    expect(server.stream.destroyed).toBe(true);
  });

  it('fails with EPROTOCOL when a response does not end with a final DONE', async () => {
    const order = 'le';
    const server = new FakeServer(
      script(order, undefined, (message) =>
        message.type === PacketType.NORMAL
          ? { packets: serverMessage([doneBytes(order, DoneStatus.MORE)]) }
          : undefined,
      ),
    );
    const error = await rejection(openSession(config(server)));
    expect(error.code).toBe('EPROTOCOL');
    expect(error.message).toContain('not a final DONE');
  });

  it('accepts packets over 512 bytes in the login response, but not over the negotiated size after it', async () => {
    const order = 'le';
    const long = 'x'.repeat(3000);
    const login = serverMessage(
      [
        eedBytes(order, { number: 1, severity: 10, message: long }),
        envChangeBytes(order, EnvChangeType.PACKET_SIZE, '2048'),
        loginAckBytes(order, LoginStatus.SUCCEED),
        doneBytes(order),
      ],
      4096,
    );
    const server = new FakeServer(
      script(order, login, (_, index) =>
        index === 2
          ? {
              packets: serverMessage(
                [eedBytes(order, { number: 1, severity: 10, message: long }), doneBytes(order)],
                4096,
              ),
            }
          : undefined,
      ),
    );
    const session = await openSession(config(server));
    expect(session.packetSize).toBe(2048);
    const error = await rejection(session.runSql('select 1'));
    expect(error.code).toBe('EPROTOCOL');
    expect(error.message).toContain('2048-byte packet size');
  });
});

describe('setup', () => {
  it('sends the session options as configured, and init as a request of its own', async () => {
    const server = new FakeServer(script('le'));
    const session = await openSession(
      config(server, {
        textSize: 65536,
        quotedIdentifier: false,
        chained: true,
        ansiNull: true,
        database: 'odd]name',
        init: 'set rowcount 10',
      }),
    );
    expect(sqlOf(server.received[1])).toBe(
      [
        'set textsize 65536',
        'set quoted_identifier off',
        'set chained on',
        'set ansinull on',
        'use [odd]]name]',
      ].join('\n'),
    );
    expect(sqlOf(server.received[2])).toBe('set rowcount 10');
    expect(session.database).toBe('odd]name');
    session.destroy();
  });

  it('sends requests in packets of the negotiated size once logged in', async () => {
    const order = 'le';
    const login = serverMessage([
      envChangeBytes(order, EnvChangeType.PACKET_SIZE, '1024'),
      loginAckBytes(order, LoginStatus.SUCCEED),
      doneBytes(order),
    ]);
    const server = new FakeServer(script(order, login));
    const init = `select '${'y'.repeat(3000)}'`;
    const session = await openSession(config(server, { init }));
    expect(session.packetSize).toBe(1024);
    expect(server.received[0]?.packetLengths.every((n) => n <= 512)).toBe(true);
    const lengths = server.received[2]?.packetLengths ?? [];
    expect(lengths.slice(0, -1).every((n) => n === 1024)).toBe(true);
    expect(sqlOf(server.received[2])).toBe(init);
    session.destroy();
  });

  it.each(['setup', 'init'])(
    'fails the connect with the server error of the %s request',
    async (which) => {
      const order = 'le';
      const failure = serverMessage([
        eedBytes(order, { number: 911, severity: 11, message: 'no such database', sqlState: '' }),
        doneBytes(order, DoneStatus.ERROR),
      ]);
      const failing = which === 'setup' ? 1 : 2;
      const server = new FakeServer(
        script(order, undefined, (_, index) =>
          index === failing ? { packets: failure } : undefined,
        ),
      );
      const error = await rejection(openSession(config(server, { init: 'select 1' })));
      expect(error).toBeInstanceOf(ServerError);
      expect(error).toMatchObject({ code: 'ESERVER', number: 911, severity: 11 });
      expect(server.stream.destroyed).toBe(true);
    },
  );
});

describe('the connect timeout and signal', () => {
  it('ETIMEOUT when the server never answers', async () => {
    const server = new FakeServer(() => undefined);
    const started = Date.now();
    const error = await rejection(openSession(config(server, { connectTimeoutMs: 50 })));
    expect(error.code).toBe('ETIMEOUT');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(server.stream.destroyed).toBe(true);
  });

  it('ECANCEL when the signal aborts, with its reason as the cause', async () => {
    const server = new FakeServer(() => undefined);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('user gave up')), 20);
    const error = await rejection(openSession(config(server, { signal: controller.signal })));
    expect(error.code).toBe('ECANCEL');
    expect((error.cause as Error).message).toBe('user gave up');
    expect(server.stream.destroyed).toBe(true);
  });

  it('ECANCEL without opening anything when the signal has already aborted', async () => {
    let opened = false;
    const socket = (): Promise<Duplex> => {
      opened = true;
      return new FakeServer(() => undefined).socket();
    };
    const base = resolveConfig({ host: 'fake', user: 'u', socket });
    const error = await rejection(openSession({ ...base, signal: AbortSignal.abort() }));
    expect(error.code).toBe('ECANCEL');
    expect(opened).toBe(false);
  });
});

describe('the socket hook', () => {
  it('gets the host, the port and the connect signal', async () => {
    const server = new FakeServer(script('le'));
    const calls: unknown[] = [];
    const base = resolveConfig({
      host: 'db.example',
      port: 4100,
      user: 'u',
      socket: (options) => {
        calls.push(options);
        return server.socket();
      },
    });
    const session = await openSession(base);
    expect(calls).toEqual([{ host: 'db.example', port: 4100, signal: expect.any(AbortSignal) }]);
    session.destroy();
  });

  it('ECONNECT when it rejects, with the rejection as the cause', async () => {
    const failure = new Error('ssh: handshake failed');
    const base = resolveConfig({ host: 'h', user: 'u', socket: () => Promise.reject(failure) });
    const error = await rejection(openSession(base));
    expect(error.code).toBe('ECONNECT');
    expect(error.message).toContain('ssh: handshake failed');
    expect(error.cause).toBe(failure);
  });

  it('an AseError it rejects with passes through', async () => {
    const failure = new AseError('ETLS', 'bad certificate');
    const base = resolveConfig({ host: 'h', user: 'u', socket: () => Promise.reject(failure) });
    expect(await rejection(openSession(base))).toBe(failure);
  });

  it('a stream it opens after the timeout is destroyed', async () => {
    const server = new FakeServer(() => undefined);
    let resolveSocket: (stream: Duplex) => void = () => {};
    const base = resolveConfig({
      host: 'h',
      user: 'u',
      connectTimeoutMs: 20,
      socket: () => new Promise((resolve) => (resolveSocket = resolve)),
    });
    const error = await rejection(openSession(base));
    expect(error.code).toBe('ETIMEOUT');
    resolveSocket(server.stream);
    await new Promise((resolve) => setImmediate(resolve));
    expect(server.stream.destroyed).toBe(true);
  });
});

describe('a logged-in session', () => {
  async function open(server: FakeServer): Promise<Session> {
    return openSession(config(server));
  }

  it('runs requests one at a time, busy meanwhile', async () => {
    let hold: ClientMessage | undefined;
    const server = new FakeServer(
      script('le', undefined, (message, index) => {
        if (index !== 2) return undefined;
        hold = message;
        return null;
      }),
    );
    const session = await open(server);
    const first = session.runSql('select 1');
    const second = session.runSql('select 2');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(hold).toBeDefined();
    expect(session.state).toBe('busy');
    // The second waits for the first's response.
    expect(server.received).toHaveLength(3);
    server.send(serverMessage([doneBytes('le')]));
    await first;
    await second;
    expect(server.received.slice(2).map(sqlOf)).toEqual(['select 1', 'select 2']);
    expect(session.state).toBe('ready');
    session.destroy();
  });

  it('a request that fails leaves the session usable', async () => {
    const server = new FakeServer(
      script('le', undefined, (_, index) =>
        index === 2
          ? {
              packets: serverMessage([
                eedBytes('le', { number: 208, severity: 16, message: 'nope not found' }),
                doneBytes('le', DoneStatus.ERROR),
              ]),
            }
          : undefined,
      ),
    );
    const session = await open(server);
    const error = await rejection(session.runSql('select * from nope'));
    expect(error).toMatchObject({ code: 'ESERVER', number: 208 });
    expect((await session.runSql('select 1')).messages).toEqual([]);
    session.destroy();
  });

  it('closes with ECLOSED when the server hangs up', async () => {
    const server = new FakeServer(script('le'));
    const session = await open(server);
    const closed = new Promise((resolve) => (session.onClose = resolve));
    server.send([], true);
    const error = (await closed) as AseError;
    expect(error.code).toBe('ECLOSED');
    expect(session.state).toBe('closed');
    expect((await rejection(session.runSql('select 1'))).code).toBe('ECLOSED');
  });

  it('closes with EPROTOCOL on a packet no request asked for', async () => {
    const server = new FakeServer(script('le'));
    const session = await open(server);
    const closed = new Promise((resolve) => (session.onClose = resolve));
    server.send(serverMessage([doneBytes('le')]));
    expect(((await closed) as AseError).code).toBe('EPROTOCOL');
  });

  it('close(): LOGOUT, the DONE, then the server closes', async () => {
    const server = new FakeServer(script('le'));
    const session = await open(server);
    let heard: unknown = 'nothing';
    session.onClose = (error) => (heard = error);
    const closing = session.close();
    expect(session.close()).toBe(closing);
    await closing;
    expect(heard).toBeUndefined();
    expect(server.received.at(-1)?.payload).toEqual(Buffer.from([0x71, 0x00]));
    expect(server.stream.destroyed).toBe(true);
    await session.close();
  });

  it('close() waits for the request in flight', async () => {
    const server = new FakeServer(script('le'));
    const session = await open(server);
    const request = session.runSql('select 1');
    await session.close();
    await request;
    expect(server.received.slice(2).map((m) => m.payload[0])).toEqual([
      TokenCode.LANGUAGE,
      TokenCode.LOGOUT,
    ]);
  });

  it('close() ends our side, then destroys the connection if the server keeps it open', async () => {
    const server = new FakeServer(
      script('le', undefined, (message) =>
        message.payload[0] === TokenCode.LOGOUT
          ? { packets: serverMessage([doneBytes('le')]) }
          : undefined,
      ),
    );
    const session = await open(server);
    const started = Date.now();
    await session.close();
    expect(server.clientEnded).toBe(true);
    // After a grace period of a second.
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(session.state).toBe('closed');
    expect(server.stream.destroyed).toBe(true);
  });

  it('close() resolves when the server hangs up before the DONE', async () => {
    const server = new FakeServer(
      script('le', undefined, (message) =>
        message.payload[0] === TokenCode.LOGOUT ? { close: true } : undefined,
      ),
    );
    const session = await open(server);
    await session.close();
    expect(session.state).toBe('closed');
  });

  it('destroy(error) rejects the request in flight with it', async () => {
    const server = new FakeServer(
      script('le', undefined, (_, index) => (index === 2 ? null : undefined)),
    );
    const session = await open(server);
    const request = session.runSql('waitfor delay "00:01:00"');
    while (server.received.length < 3) await new Promise((resolve) => setImmediate(resolve));
    const reason = new AseError('ETIMEOUT', 'too slow');
    let heard: unknown;
    session.onClose = (error) => (heard = error);
    session.destroy(reason);
    expect(await rejection(request)).toBe(reason);
    expect(heard).toBe(reason);
    expect(server.stream.destroyed).toBe(true);
    await session.close();
  });
});
