// The session against a scripted server (no ASE): login replayed from the
// isql, jTDS and jConnect captures, then the setup batch and the logout
// (docs/protocol/01 §6-9), and how failures surface.

import { constants, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { describe, expect, it, onTestFinished } from 'vitest';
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
import { MsgId } from '../../../src/protocol/tokens/msg.ts';
import { openSession } from '../../../src/session/open.ts';
import type { Session, SessionConfig } from '../../../src/session/session.ts';
import { DataType } from '../../../src/types/datatypes.ts';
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
  keyOfferBytes,
  loginAckBytes,
  parseMessage,
  text8,
  tokenBytes,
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

/** ROWFMT with one LONGCHAR column, and a ROW with `value`. */
function textResult(value: Buffer): Buffer[] {
  return [
    tokenBytes('le', TokenCode.ROWFMT, (w) => {
      text8(w.u16(1), 'v').u8(0).i32(2).u8(DataType.LONGCHAR).u32(255);
      text8(w, '');
    }),
    tokenBytes('le', TokenCode.ROW, (w) => w.u32(value.length).bytes(value)),
  ];
}

/** The login record's `lcharset`. */
function lcharset(login: ClientMessage | undefined): string {
  const payload = login?.payload ?? Buffer.alloc(0);
  return payload.subarray(525, 525 + (payload[555] ?? 0)).toString('latin1');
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
        'set transaction isolation level 1',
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

describe('password encryption (01 §7.2)', () => {
  const RSA = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const NONCE = Buffer.alloc(32, 0x5a);

  /** LOGINACK(NEGOTIATE) with a key offer, as ASE sends it. */
  const offer = (order: ByteOrder, msgId: number = MsgId.SEC_ENCRYPT3): Buffer[] =>
    serverMessage([
      loginAckBytes(order, LoginStatus.NEGOTIATE),
      keyOfferBytes(order, msgId, RSA.publicKey, NONCE),
      doneBytes(order),
    ]);

  /** The MSG ids in a reply, and its LONGBINARY values: what follows each `d7 … <u32 length>`. */
  function readReply(payload: Buffer): { ids: number[]; ciphertexts: Buffer[] } {
    const ids: number[] = [];
    const ciphertexts: Buffer[] = [];
    for (let at = 0; at < payload.length; ) {
      expect(payload[at]).toBe(TokenCode.MSG);
      ids.push(payload.readUInt16LE(at + 3));
      at += 5;
      expect(payload[at]).toBe(TokenCode.PARAMFMT);
      const count = payload.readUInt16LE(at + 3);
      at += 3 + payload.readUInt16LE(at + 1);
      expect(payload[at]).toBe(TokenCode.PARAMS);
      at += count === 2 ? 2 : 1; // the remote server name, empty
      const length = payload.readUInt32LE(at);
      ciphertexts.push(payload.subarray(at + 4, at + 4 + length));
      at += 4 + length;
    }
    return { ids, ciphertexts };
  }

  function decrypt(ciphertext: Buffer | undefined): Buffer {
    return privateDecrypt(
      { key: RSA.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
      ciphertext ?? Buffer.alloc(0),
    );
  }

  it.each([
    // CT-Lib asked for command encryption: ENCRYPT4, which also wants a session key.
    { file: 'isql/encrypted-password', ids: [31, 32, 34] },
    { file: 'jconnect/encrypted-password', ids: [31, 32] },
    { file: 'ase157/jconnect-encrypted-password', ids: [31, 32] },
  ])('$file: replayed, the password encrypted with the server key', async ({ file, ids }) => {
    const capture = loadCapture(file);
    const order = capture.byteOrder;
    const [negotiation, success] = capture.messages.s2c;
    const server = new FakeServer(
      script(
        order,
        (negotiation?.packets ?? []).map((p) => p.bytes),
        (message) =>
          message.payload[0] === TokenCode.MSG
            ? { packets: (success?.packets ?? []).map((p) => p.bytes) }
            : undefined,
      ),
    );
    const session = await openSession(config(server, { byteOrder: order }));
    expect(session.state).toBe('ready');
    expect(session.serverInfo.name).toBe('ASE');
    const done = parseMessage([success?.payload ?? Buffer.alloc(0)], order).at(-1);
    expect(session.spid).toBe(done?.type === 'DONE' ? done.count : -1);

    const [login, reply] = server.received;
    // Asked to encrypt, so no password in the login record.
    expect(login?.payload[514]).toBe(0xa1);
    expect(login?.payload[92]).toBe(0);
    // One NORMAL message, in the login's 512-byte packets.
    expect(reply?.type).toBe(PacketType.NORMAL);
    const length = (reply?.payload.length ?? 0) + 8;
    expect(reply?.packetLengths[0]).toBe(Math.min(length, 512));
    expect(reply?.packetLengths.every((l) => l <= 512)).toBe(true);
    const msgIds = [...(reply?.payload ?? Buffer.alloc(0))]
      .map((byte, at, all) => (byte === TokenCode.MSG && all[at + 1] === 3 ? at : -1))
      .filter((at) => at >= 0 && reply?.payload[at + 2] === 1)
      .map((at) => {
        const id = reply?.payload.subarray(at + 3, at + 5) ?? Buffer.alloc(2);
        return order === 'le' ? id.readUInt16LE() : id.readUInt16BE();
      });
    expect(msgIds).toEqual(ids);
    await session.close();
  });

  it('sends nonce ‖ password, its first 30 bytes in utf8, under RSA-OAEP', async () => {
    const password = 'pässwörd€ with more than 30 bytes';
    const server = new FakeServer(
      script('le', offer('le'), (message) =>
        message.payload[0] === TokenCode.MSG ? { packets: LOGIN_OK('le') } : undefined,
      ),
    );
    const session = await openSession(config(server, { password }));
    expect(session.spid).toBe(42);
    expect(session.packetSize).toBe(2048);
    const { ids, ciphertexts } = readReply(server.received[1]?.payload ?? Buffer.alloc(0));
    expect(ids).toEqual([MsgId.SEC_LOGPWD3, MsgId.SEC_REMPWD3]);
    const expected = Buffer.concat([NONCE, Buffer.from(password, 'utf8').subarray(0, 30)]);
    expect(decrypt(ciphertexts[0])).toEqual(expected);
    // The remote password: the same ciphertext.
    expect(ciphertexts[1]).toEqual(ciphertexts[0]);
    await session.close();
  });

  it('keeps the messages of both login responses when the password is encrypted', async () => {
    const order = 'le';
    const negotiation = serverMessage([
      eedBytes(order, { number: 4023, severity: 10, message: 'expires soon' }),
      loginAckBytes(order, LoginStatus.NEGOTIATE),
      keyOfferBytes(order, MsgId.SEC_ENCRYPT3, RSA.publicKey, NONCE),
      doneBytes(order),
    ]);
    const success = serverMessage([
      eedBytes(order, { number: 5704, severity: 10, message: 'charset set' }),
      loginAckBytes(order, LoginStatus.SUCCEED),
      doneBytes(order, 0, 42),
    ]);
    const server = new FakeServer(
      script(order, negotiation, (message) =>
        message.payload[0] === TokenCode.MSG ? { packets: success } : undefined,
      ),
    );
    const session = await openSession(config(server));
    expect(session.loginMessages.map((m) => m.number)).toEqual([4023, 5704]);
    session.destroy();
  });

  it('sends the password in the client charset asked for', async () => {
    const server = new FakeServer(
      script('le', offer('le'), (message) =>
        message.payload[0] === TokenCode.MSG ? { packets: LOGIN_OK('le') } : undefined,
      ),
    );
    const session = await openSession(config(server, { password: 'pässwörd', charset: 'cp850' }));
    expect(lcharset(server.received[0])).toBe('cp850');
    const { ciphertexts } = readReply(server.received[1]?.payload ?? Buffer.alloc(0));
    // cp850 has ä at 0x84 and ö at 0x94.
    const cp850 = Buffer.from('p\x84ssw\x94rd', 'latin1');
    expect(decrypt(ciphertexts[0])).toEqual(Buffer.concat([NONCE, cp850]));
    await session.close();
  });

  it('ENCRYPT4: also a random 32-byte session key, encrypted with the nonce', async () => {
    const server = new FakeServer(
      script('le', offer('le', MsgId.SEC_ENCRYPT4), (message) =>
        message.payload[0] === TokenCode.MSG ? { packets: LOGIN_OK('le') } : undefined,
      ),
    );
    const session = await openSession(config(server));
    const { ids, ciphertexts } = readReply(server.received[1]?.payload ?? Buffer.alloc(0));
    expect(ids).toEqual([MsgId.SEC_LOGPWD3, MsgId.SEC_REMPWD3, MsgId.SEC_SYMKEY]);
    const key = decrypt(ciphertexts[2]);
    expect(key).toHaveLength(32 + 32);
    expect(key.subarray(0, 32)).toEqual(NONCE);
    await session.close();
  });

  it('a wrong password: ELOGIN with the server message', async () => {
    const refused = serverMessage([
      loginAckBytes('le', LoginStatus.FAIL),
      eedBytes('le', { number: 4002, severity: 14, message: 'Login failed.' }),
      doneBytes('le', DoneStatus.ERROR),
    ]);
    const server = new FakeServer(
      script('le', offer('le'), (message) =>
        message.payload[0] === TokenCode.MSG ? { packets: refused, close: true } : undefined,
      ),
    );
    const error = await rejection(openSession(config(server)));
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ code: 'ELOGIN', number: 4002 });
    expect(server.stream.destroyed).toBe(true);
  });

  it('a second negotiation: EPROTOCOL', async () => {
    const server = new FakeServer(
      script('le', offer('le'), (message) =>
        message.payload[0] === TokenCode.MSG ? { packets: offer('le') } : undefined,
      ),
    );
    const error = await rejection(openSession(config(server)));
    expect(error.code).toBe('EPROTOCOL');
    expect(error.message).toContain('second time');
  });

  it.each([
    [MsgId.SEC_ENCRYPT, 'require'],
    [MsgId.SEC_ENCRYPT2, 'require'],
    [99, 'prefer'],
  ] as const)('MSG %i with passwordEncryption %s: ELOGIN', async (msgId, passwordEncryption) => {
    const server = new FakeServer(script('le', offer('le', msgId)));
    const error = await rejection(openSession(config(server, { passwordEncryption })));
    expect(error.code).toBe('ELOGIN');
    expect(error.message).toContain(`MSG ${msgId}`);
    expect(server.received).toHaveLength(1);
    expect(server.stream.destroyed).toBe(true);
  });

  it.each([MsgId.SEC_ENCRYPT, MsgId.SEC_ENCRYPT2])(
    'MSG %i with passwordEncryption prefer: a second connection, the password in clear',
    async (msgId) => {
      const servers = [
        new FakeServer(script('le', offer('le', msgId))),
        new FakeServer(script('le')),
      ];
      let opened = 0;
      const socket = (): Promise<Duplex> => {
        const server = servers[opened++];
        return server === undefined
          ? Promise.reject(new Error('a third connection'))
          : server.socket();
      };
      const session = await openSession(
        config(servers[0] as FakeServer, { socket, passwordEncryption: 'prefer' }),
      );
      expect(session.state).toBe('ready');
      expect(opened).toBe(2);
      expect(servers[0]?.stream.destroyed).toBe(true);
      expect(servers[0]?.received).toHaveLength(1);
      const login = servers[1]?.received[0]?.payload ?? Buffer.alloc(0);
      expect(login[514]).toBe(0);
      expect(login.subarray(62, 62 + (login[92] ?? 0)).toString()).toBe('pw');
      await session.close();
    },
  );

  it('disable: the password in clear in the login record', async () => {
    const server = new FakeServer(script('le'));
    const session = await openSession(config(server, { passwordEncryption: 'disable' }));
    const login = server.received[0]?.payload ?? Buffer.alloc(0);
    expect(login[514]).toBe(0);
    expect(login[92]).toBe(2);
    expect(login.subarray(62, 64).toString()).toBe('pw');
    await session.close();
  });

  it('disable: the password in clear, in the client charset asked for', async () => {
    const server = new FakeServer(script('le'));
    const session = await openSession(
      config(server, { passwordEncryption: 'disable', password: 'pässwörd', charset: 'iso_1' }),
    );
    const login = server.received[0]?.payload ?? Buffer.alloc(0);
    expect(login.subarray(62, 62 + (login[92] ?? 0))).toEqual(Buffer.from('pässwörd', 'latin1'));
    expect(lcharset(server.received[0])).toBe('iso_1');
    await session.close();
  });

  it('disable: a server that negotiates anyway fails the login with ELOGIN', async () => {
    const server = new FakeServer(script('le', offer('le')));
    const error = await rejection(openSession(config(server, { passwordEncryption: 'disable' })));
    expect(error.code).toBe('ELOGIN');
    expect(error.message).toContain('sent in clear');
  });
});

describe('login', () => {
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

  it('refused with a reason before 4002, whatever its severity: its text in the message, number 4002', async () => {
    const order = 'le';
    const packetSize =
      'The packet size (16384) specified at login time is illegal. Legal values are between 512 and 4096.';
    const refused = serverMessage([
      eedBytes(order, { number: 4024, severity: 10, message: packetSize }),
      loginAckBytes(order, LoginStatus.FAIL),
      eedBytes(order, { number: 4002, severity: 14, message: 'Login failed.' }),
      doneBytes(order, DoneStatus.ERROR),
    ]);
    const server = new FakeServer(script(order, refused));
    const error = (await rejection(openSession(config(server)))) as ServerError;
    expect(error).toMatchObject({ code: 'ELOGIN', number: 4002, severity: 14 });
    expect(error.message).toBe(`Login failed: ${packetSize}`);
    expect(error.messages.map((m) => m.number)).toEqual([4024, 4002]);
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

  it('fails with ECHARSET when the server falls back to a charset it has no codec for', async () => {
    const order = 'le';
    const login = serverMessage([
      envChangeBytes(order, EnvChangeType.CHARSET, '', 'euccns'),
      loginAckBytes(order, LoginStatus.SUCCEED),
      doneBytes(order),
    ]);
    const server = new FakeServer(script(order, login));
    const error = await rejection(openSession(config(server)));
    expect(error.code).toBe('ECHARSET');
    expect(error.message).toContain('euccns');
    expect(server.stream.destroyed).toBe(true);
  });

  it('asks for the charset option, and reads and writes in it (cp850, built in)', async () => {
    const order = 'le';
    const login = serverMessage([
      envChangeBytes(order, EnvChangeType.CHARSET, 'cp850', 'iso_1'),
      loginAckBytes(order, LoginStatus.SUCCEED),
      doneBytes(order),
    ]);
    // cp850 has é at 0x82.
    const select = Buffer.from("select '\x82'", 'latin1');
    const server = new FakeServer(
      script(order, login, (message) =>
        message.payload.subarray(6).equals(select)
          ? { packets: serverMessage([...textResult(Buffer.from([0x82])), doneBytes(order)]) }
          : undefined,
      ),
    );
    const session = await openSession(config(server, { charset: 'cp850' }));
    expect(lcharset(server.received[0])).toBe('cp850');
    expect(session.charset).toBe('cp850');
    const { tokens } = await session.runSql("select 'é'");
    expect(tokens.flatMap((t) => (t.type === 'ROW' ? [t.values] : []))).toEqual([['é']]);
    // Text cp850 can't hold fails before it is sent.
    const error = await rejection(session.runSql("select '€'"));
    expect(error.code).toBe('ECHARSET');
    expect(error.message).toBe("U+20AC can't be sent in the session charset cp850");
    expect(session.state).toBe('ready');
    session.destroy();
  });

  it('reads text in the server charset when it refuses the charset asked for', async () => {
    const order = 'le';
    // No conversion between ascii_8 and the server's iso_1 (LIVE).
    const login = serverMessage([
      eedBytes(order, {
        number: 2401,
        severity: 10,
        message: 'Character set conversion is not available',
      }),
      eedBytes(order, { number: 2411, severity: 10, message: 'No conversions will be done.' }),
      envChangeBytes(order, EnvChangeType.CHARSET, '', 'iso_1'),
      loginAckBytes(order, LoginStatus.SUCCEED),
      doneBytes(order),
    ]);
    const server = new FakeServer(script(order, login));
    const session = await openSession(config(server, { charset: 'ascii_8' }));
    expect(lcharset(server.received[0])).toBe('ascii_8');
    expect(session.charset).toBe('iso_1');
    session.destroy();
  });

  it('fails with ECHARSET before anything is sent when the charset asked for has no codec', async () => {
    let opened = false;
    const server = new FakeServer(script('le'));
    const socket = (): ReturnType<typeof server.socket> => {
      opened = true;
      return server.socket();
    };
    const error = await rejection(openSession(config(server, { charset: 'cp932', socket })));
    expect(error.code).toBe('ECHARSET');
    expect(error.message).toContain('cp932');
    expect(opened).toBe(false);
  });

  it('fails before anything is sent when the password can’t be sent in the charset, encrypted too', async () => {
    let opened = false;
    const server = new FakeServer(script('le'));
    const socket = (): ReturnType<typeof server.socket> => {
      opened = true;
      return server.socket();
    };
    for (const passwordEncryption of ['require', 'prefer', 'disable'] as const) {
      const options = { charset: 'iso_1', password: 'pass€word', passwordEncryption, socket };
      const error = await openSession(config(server, options)).then(
        () => undefined,
        (thrown: unknown) => thrown as Error,
      );
      expect(error).toBeInstanceOf(RangeError);
      expect(error?.message).toBe('password has characters outside iso_1');
    }
    expect(opened).toBe(false);
  });

  it('takes a codec for a charset from the codec option', async () => {
    const order = 'le';
    const login = serverMessage([
      envChangeBytes(order, EnvChangeType.CHARSET, 'euccns', 'iso_1'),
      loginAckBytes(order, LoginStatus.SUCCEED),
      doneBytes(order),
    ]);
    // A stand-in for EUC-TW: α at 0xE1.
    const euccns = {
      encode: (text: string) => Buffer.from(text.replaceAll('α', '\xe1'), 'latin1'),
      decode: (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1').replaceAll('\xe1', 'α'),
    };
    const server = new FakeServer(
      script(order, login, (message) =>
        message.payload.subarray(6).equals(Buffer.from("select '\xe1'", 'latin1'))
          ? { packets: serverMessage([...textResult(Buffer.from([0xe1])), doneBytes(order)]) }
          : undefined,
      ),
    );
    const codec = (name: string) => (name === 'euccns' ? euccns : undefined);
    const session = await openSession(config(server, { charset: 'euccns', codec }));
    expect(session.charset).toBe('euccns');
    const { tokens } = await session.runSql("select 'α'");
    expect(tokens.flatMap((t) => (t.type === 'ROW' ? [t.values] : []))).toEqual([['α']]);
    session.destroy();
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

  it('fails with EPROTOCOL when the server sends less than a packet and closes', async () => {
    const server = new FakeServer(() => ({ packets: [Buffer.from([4, 1, 0])], close: true }));
    const error = await rejection(openSession(config(server)));
    expect(error.code).toBe('EPROTOCOL');
    expect(error.message).toMatch(/^stream ended at byte 0, 3 bytes into a packet header/);
  });

  it('fails with ETLS when that is a TLS alert: a TLS port answering a plaintext login', async () => {
    const alert = Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x46]);
    const server = new FakeServer(() => ({ packets: [alert], close: true }));
    const error = await rejection(openSession(config(server)));
    expect(error.code).toBe('ETLS');
    expect(error.message).toMatch(/the port speaks TLS, so connect with the tls option/);
    expect(error.cause).toMatchObject({
      code: 'EPROTOCOL',
      message: expect.stringMatching(/^stream ended at byte 0, 7 bytes into a packet header/),
    });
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

describe('an expired password (EED 4022, 01 §7.4)', () => {
  const order = 'le';
  const EXPIRED = 'The password has expired, but you are still allowed to log in.';
  const login = serverMessage([
    eedBytes(order, { number: 4022, severity: 10, message: EXPIRED }),
    loginAckBytes(order, LoginStatus.SUCCEED),
    doneBytes(order, 0, 42),
  ]);
  const isLanguage = (message: ClientMessage): boolean =>
    message.type === PacketType.NORMAL && message.payload[0] === TokenCode.LANGUAGE;

  it('without newPassword: ELOGIN 4022 before the setup batch, the login’s messages attached', async () => {
    const server = new FakeServer(script(order, login));
    const error = (await rejection(openSession(config(server)))) as ServerError;
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ code: 'ELOGIN', number: 4022, message: EXPIRED });
    expect(error.messages.map((m) => m.number)).toEqual([4022]);
    // Only the login went out.
    expect(server.received).toHaveLength(1);
    expect(server.stream.destroyed).toBe(true);
  });

  it('with newPassword: sp_password first, quotes doubled, then the setup batch', async () => {
    const server = new FakeServer(
      script(order, login, (message) =>
        isLanguage(message) && sqlOf(message).startsWith('exec sp_password')
          ? {
              packets: serverMessage([
                eedBytes(order, { number: 0, severity: 10, message: 'Password correctly set.' }),
                doneBytes(order),
              ]),
            }
          : undefined,
      ),
    );
    const session = await openSession(config(server, { password: "o'ld", newPassword: "n'ew" }));
    expect(session.state).toBe('ready');
    expect(sqlOf(server.received[1])).toBe("exec sp_password 'o''ld', 'n''ew'");
    expect(sqlOf(server.received[2])).toMatch(/^set textsize/);
    expect(session.loginMessages.map((m) => m.number)).toEqual([4022, 0]);
    session.destroy();
  });

  it('a refused change rejects with the server’s error, and no password in it', async () => {
    const server = new FakeServer(
      script(order, login, (message) =>
        isLanguage(message) && sqlOf(message).startsWith('exec sp_password')
          ? {
              packets: serverMessage([
                eedBytes(order, {
                  number: 17720,
                  severity: 16,
                  message: 'Error:  Unable to set the Password.',
                }),
                doneBytes(order, DoneStatus.ERROR),
              ]),
            }
          : undefined,
      ),
    );
    const error = (await rejection(
      openSession(config(server, { password: 'secret12', newPassword: 'x' })),
    )) as ServerError;
    expect(error).toMatchObject({ code: 'ESERVER', number: 17720 });
    expect(JSON.stringify({ ...error, message: error.message })).not.toMatch(/secret12/);
    expect(server.received).toHaveLength(2);
  });

  /** The 4022 login, with the CHARSET ENVCHANGE that names the server's charset. */
  const loginOn = (server: string): Buffer[] =>
    serverMessage([
      envChangeBytes(order, EnvChangeType.CHARSET, 'utf8', server),
      eedBytes(order, { number: 4022, severity: 10, message: EXPIRED }),
      loginAckBytes(order, LoginStatus.SUCCEED),
      doneBytes(order, 0, 42),
    ]);

  it('refuses a non-ASCII newPassword over a utf8 session on an iso_1 server, before sending it', async () => {
    const server = new FakeServer(script(order, loginOn('iso_1')));
    const error = await rejection(openSession(config(server, { newPassword: 'pässwörd' })));
    expect(error).toMatchObject({ code: 'ECHARSET' });
    expect(error.message).not.toMatch(/pässwörd/);
    expect(server.received).toHaveLength(1);
  });

  it('takes a non-ASCII newPassword on a utf8 server', async () => {
    const server = new FakeServer(script(order, loginOn('utf8')));
    const session = await openSession(config(server, { newPassword: 'pässwörd' }));
    expect(sqlOf(server.received[1])).toBe("exec sp_password 'pw', 'pässwörd'");
    session.destroy();
  });

  it('a setup failure after the change says the password was changed', async () => {
    const server = new FakeServer(
      script(order, login, (message) => {
        if (!isLanguage(message)) return undefined;
        const sql = sqlOf(message);
        if (sql.startsWith('exec sp_password')) {
          return { packets: serverMessage([doneBytes(order)]) };
        }
        return /^use /m.test(sql)
          ? {
              packets: serverMessage([
                eedBytes(order, { number: 911, severity: 11, message: 'no such database' }),
                doneBytes(order, DoneStatus.ERROR),
              ]),
            }
          : undefined;
      }),
    );
    const error = (await rejection(
      openSession(config(server, { newPassword: 'new_pw', database: 'nope' })),
    )) as ServerError;
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ code: 'ESERVER', number: 911 });
    expect(error.message).toMatch(/^no such database \(the expired password was changed/);
    expect(error.cause).toBeInstanceOf(ServerError);
  });

  it('keeps no newPassword on the session', async () => {
    const server = new FakeServer(
      script(order, login, (message) =>
        isLanguage(message) && sqlOf(message).startsWith('exec sp_password')
          ? { packets: serverMessage([doneBytes(order)]) }
          : undefined,
      ),
    );
    const session = await openSession(config(server, { newPassword: 'new_pw' }));
    expect(session.config.newPassword).toBeUndefined();
    session.destroy();
  });

  it('newPassword is ignored when the password hasn’t expired', async () => {
    const server = new FakeServer(script(order));
    const session = await openSession(config(server, { newPassword: 'unused' }));
    expect(sqlOf(server.received[1])).toMatch(/^set textsize/);
    session.destroy();
  });

  it('a newPassword the client charset can’t hold fails before anything is sent', async () => {
    const server = new FakeServer(script(order));
    const error = await openSession(
      config(server, { charset: 'iso_1', newPassword: 'p日本' }),
    ).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(RangeError);
    expect(String(error)).not.toMatch(/日本/);
    expect(server.received).toHaveLength(0);
  });
});

describe.each<Chunking>(['packets', 'bytes'])('a failed login script (01 §6.4), %s', (chunking) => {
  const order = 'le';
  const SCRIPT_FAILED =
    "Execution of login script 'dbo.no_entry' failed with last error = 20001. See server errorlog for details.";
  const login = serverMessage([
    envChangeBytes(order, EnvChangeType.DATABASE, 'ase_node_test', 'master'),
    eedBytes(order, {
      number: 5701,
      severity: 10,
      message: "Changed database context to 'ase_node_test'.",
    }),
    loginAckBytes(order, LoginStatus.SUCCEED),
    doneBytes(order, 0, 42),
  ]);
  /** What ASE sends once the script has failed: a lone EED, no DONE; then it closes. */
  const parting = serverMessage([
    eedBytes(order, { number: 1638, severity: 16, message: SCRIPT_FAILED }),
  ]);

  async function expectScriptFailed(server: FakeServer): Promise<void> {
    const error = (await rejection(openSession(config(server)))) as ServerError;
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ code: 'ELOGIN', number: 1638, message: SCRIPT_FAILED });
    expect(error.messages.map((m) => m.number)).toEqual([5701, 1638]);
    expect(server.stream.destroyed).toBe(true);
  }

  it('right behind the login response: ELOGIN 1638, the login’s messages attached', async () => {
    const server = new FakeServer(
      script(order, undefined, (message) =>
        message.type === PacketType.LOGIN
          ? { packets: [...login, ...parting], close: true }
          : undefined,
      ),
      chunking,
    );
    await expectScriptFailed(server);
  });

  it('where the setup batch’s answer should be: ELOGIN 1638', async () => {
    const server = new FakeServer(
      script(order, login, (message) =>
        message.type === PacketType.NORMAL ? { packets: parting, close: true } : undefined,
      ),
      chunking,
    );
    await expectScriptFailed(server);
  });

  it('a whole message no request asked for, with the login response: still EPROTOCOL', async () => {
    const server = new FakeServer(
      script(order, undefined, (message) =>
        message.type === PacketType.LOGIN
          ? { packets: [...login, ...serverMessage([doneBytes(order)])] }
          : undefined,
      ),
      chunking,
    );
    const error = await rejection(openSession(config(server)));
    expect(error.code).toBe('ECLOSED');
    expect(error.cause).toMatchObject({
      code: 'EPROTOCOL',
      message: expect.stringContaining('no request in flight'),
    });
  });

  it('an error other than 1638 without a DONE, unasked: still EPROTOCOL', async () => {
    const other = serverMessage([
      eedBytes(order, { number: 4002, severity: 14, message: 'Login failed.' }),
    ]);
    const server = new FakeServer(
      script(order, undefined, (message) =>
        message.type === PacketType.LOGIN
          ? { packets: [...login, ...other], close: true }
          : undefined,
      ),
      chunking,
    );
    const error = await rejection(openSession(config(server)));
    expect(error.code).toBe('ECLOSED');
    expect(error.cause).toMatchObject({ code: 'EPROTOCOL' });
  });

  it('right behind the last setup answer: ELOGIN 1638, not an open session', async () => {
    const server = new FakeServer(
      script(order, login, (message) =>
        message.type === PacketType.NORMAL
          ? { packets: [...serverMessage([doneBytes(order)]), ...parting], close: true }
          : undefined,
      ),
      chunking,
    );
    await expectScriptFailed(server);
  });

  it('a message without a final DONE and no error is still EPROTOCOL', async () => {
    const server = new FakeServer(
      script(order, login, (message) =>
        message.type === PacketType.NORMAL
          ? {
              packets: serverMessage([eedBytes(order, { number: 0, severity: 10, message: 'hi' })]),
            }
          : undefined,
      ),
      chunking,
    );
    const error = await rejection(openSession(config(server)));
    expect(error.code).toBe('EPROTOCOL');
    expect(error.message).toContain('not a final DONE');
  });

  it('once the session is open, an error without a final DONE is EPROTOCOL', async () => {
    const server = new FakeServer(
      script(order, login, (_, index) => (index === 2 ? { packets: parting } : undefined)),
      chunking,
    );
    const session = await openSession(config(server));
    onTestFinished(() => session.destroy());
    const error = await rejection(session.runSql('select 1'));
    expect(error.code).toBe('EPROTOCOL');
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
        isolationLevel: 3,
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
        'set transaction isolation level 3',
        'use [odd]]name]',
      ].join('\n'),
    );
    expect(sqlOf(server.received[2])).toBe('set rowcount 10');
    expect(session.database).toBe('odd]name');
    session.destroy();
  });

  it('keeps the messages of the login, the setup batch and init, in order, as loginMessages', async () => {
    const order = 'le';
    const login = serverMessage([
      eedBytes(order, {
        number: 4023,
        severity: 10,
        message: 'Your password will expire in 1.0 days.',
      }),
      eedBytes(order, { number: 5703, severity: 10, message: 'Changed language setting.' }),
      loginAckBytes(order, LoginStatus.SUCCEED),
      doneBytes(order, 0, 42),
    ]);
    const server = new FakeServer(
      script(order, login, (message) =>
        message.payload[0] === TokenCode.LANGUAGE && sqlOf(message) === "print 'from init'"
          ? {
              packets: serverMessage([
                eedBytes(order, { number: 0, severity: 10, message: 'from init' }),
                doneBytes(order),
              ]),
            }
          : undefined,
      ),
    );
    const session = await openSession(
      config(server, { database: 'sales', init: "print 'from init'" }),
    );
    const heard: number[] = [];
    session.onMessage = (message) => heard.push(message.number);
    expect(session.loginMessages.map((m) => m.number)).toEqual([4023, 5703, 5701, 0]);
    expect(session.loginMessages[0]?.message).toBe('Your password will expire in 1.0 days.');
    // Once open, the driver's own messages (the logout's) go to onMessage, and aren't added.
    await session.close();
    expect(heard).toEqual([]);
    expect(session.loginMessages).toHaveLength(4);
  });

  it('a failed setup rejects with the setup’s messages attached', async () => {
    const order = 'le';
    const server = new FakeServer(
      script(order, LOGIN_OK(order), (message) =>
        message.payload[0] === TokenCode.LANGUAGE && /^use /m.test(sqlOf(message))
          ? {
              packets: serverMessage([
                eedBytes(order, { number: 911, severity: 11, message: 'no such database' }),
                doneBytes(order, DoneStatus.ERROR),
              ]),
            }
          : undefined,
      ),
    );
    const error = (await rejection(
      openSession(config(server, { database: 'nope' })),
    )) as ServerError;
    expect(error).toBeInstanceOf(ServerError);
    expect(error.number).toBe(911);
    expect(error.messages.map((m) => m.number)).toEqual([911]);
    // The driver's own request keeps no results to attach.
    expect(error.partial).toBeUndefined();
  });

  it('init takes no request timeout, and reads its rows by the default mapping, keeping none', async () => {
    const order = 'le';
    let answer: (() => void) | undefined;
    const server = new FakeServer(
      script(order, LOGIN_OK(order), (message) => {
        if (message.payload[0] !== TokenCode.LANGUAGE || sqlOf(message) !== 'select v') {
          return undefined;
        }
        answer = () =>
          server.send(serverMessage([...textResult(Buffer.from('x')), doneBytes(order)]));
        return null;
      }),
    );
    const opening = openSession(
      config(server, { init: 'select v', requestTimeoutMs: 20, rowMode: 'array' }),
    );
    for (let i = 0; i < 100 && answer === undefined; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    answer?.();
    const session = await opening;
    expect(session.state).toBe('ready');
    // No attention was sent: 0 login, 1 setup, 2 init.
    expect(server.received).toHaveLength(3);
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

  it('close() settles when the server never answers the LOGOUT', async () => {
    // A link that died silently (a VPN that dropped, a laptop that slept):
    // the LOGOUT goes out and nothing comes back, not even a FIN. close()
    // promises to destroy the connection when the logout fails, so it must
    // not wait forever: app shutdown, `await using` and pool drains do.
    const server = new FakeServer(
      script('le', undefined, (message) =>
        message.payload[0] === TokenCode.LOGOUT ? null : undefined,
      ),
    );
    const session = await open(server);
    onTestFinished(() => session.destroy());
    const outcome = await Promise.race([
      session.close().then(() => 'closed'),
      new Promise((resolve) => setTimeout(resolve, 5000, 'close() still pending after 5 s')),
    ]);
    expect(outcome).toBe('closed');
    expect(session.state).toBe('closed');
    expect(server.stream.destroyed).toBe(true);
  }, 10_000);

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

describe('the session charset after set char_convert (02 §5.1)', () => {
  /**
   * A server on iso_1 that converts to utf8 until `set char_convert`
   * changes it, sending the ENVCHANGEs ASE 16 sends (LIVE): `utf8 → ""`
   * for `off`, `"" → iso_1` for `on` (though it converts to utf8 again),
   * and none for `set char_convert <charset>`. `@@client_csname`, printed,
   * tells the truth.
   */
  class CharsetServer extends FakeServer {
    actual = 'utf8';

    constructor() {
      super(
        script('le', undefined, (message) => {
          if (message.type === PacketType.LOGIN || message.payload[0] !== TokenCode.LANGUAGE) {
            return undefined;
          }
          const sql = message.payload.subarray(6).toString('latin1');
          const tokens: Buffer[] = [];
          for (const statement of sql.split('\n')) {
            if (statement === 'set char_convert off') {
              this.actual = 'iso_1';
              tokens.push(envChangeBytes('le', EnvChangeType.CHARSET, '', 'utf8'));
            } else if (statement === 'set char_convert on') {
              this.actual = 'utf8';
              tokens.push(envChangeBytes('le', EnvChangeType.CHARSET, 'iso_1', ''));
            } else if (statement.startsWith('set char_convert ')) {
              this.actual = statement.slice('set char_convert '.length);
            } else if (statement === "print 'sybase_ase_node_csname:%1!', @@client_csname") {
              // As with `set statistics time on`: other number-0 messages around it (LIVE).
              const stat = { number: 0, severity: 10, message: 'Adaptive Server cpu time: 0 ms.' };
              tokens.push(
                eedBytes('le', stat),
                eedBytes('le', {
                  number: 0,
                  severity: 10,
                  message: `sybase_ase_node_csname:${this.actual}`,
                }),
                eedBytes('le', stat),
              );
            } else if (statement === 'select name') {
              const encoding = this.actual === 'utf8' ? 'utf8' : 'latin1';
              tokens.push(...textResult(Buffer.from('café', encoding)));
            } else {
              return undefined;
            }
            tokens.push(doneBytes('le', DoneStatus.MORE));
          }
          return { packets: serverMessage([...tokens, doneBytes('le')]) };
        }),
      );
    }

    /** The SQL of every request after the login and setup, as the server received it. */
    requests(): Buffer[] {
      return this.received.slice(2).map((m) => m.payload.subarray(6));
    }
  }

  async function rows(session: Session, sql: string): Promise<unknown[]> {
    const { tokens } = await session.runSql(sql);
    return tokens.flatMap((t) => (t.type === 'ROW' ? [t.values] : []));
  }

  it('off: reads and writes the server charset, from the login ENVCHANGE', async () => {
    const server = new CharsetServer();
    const session = await openSession(config(server));
    expect(await rows(session, 'set char_convert off\nselect name')).toEqual([['café']]);
    expect(session.charset).toBe('iso_1');
    await session.runSql("select 'é'");
    expect(server.requests().at(-1)).toEqual(Buffer.from("select 'é'", 'latin1'));
    session.destroy();
  });

  it('on again: back to the charset before off, whatever the ENVCHANGE names', async () => {
    const server = new CharsetServer();
    const session = await openSession(config(server));
    await session.runSql('set char_convert off');
    expect(await rows(session, 'set char_convert on\nselect name')).toEqual([['café']]);
    expect(session.charset).toBe('utf8');
    session.destroy();
  });

  it('a change with no ENVCHANGE: asks the server for @@client_csname', async () => {
    const server = new CharsetServer();
    const session = await openSession(config(server));
    await session.runSql('set char_convert off');
    await session.runSql('set char_convert utf8');
    expect(server.requests().at(-1)?.toString()).toBe(
      "print 'sybase_ase_node_csname:%1!', @@client_csname",
    );
    expect(session.charset).toBe('utf8');
    expect(await rows(session, 'select name')).toEqual([['café']]);
    session.destroy();
  });

  it('query() follows it too, before it resolves', async () => {
    const server = new CharsetServer();
    const session = await openSession(config(server));
    await session.execute({ sql: 'set char_convert off' }).collect();
    expect(session.charset).toBe('iso_1');
    // No ENVCHANGE for this one: only @@client_csname tells.
    await session.execute({ sql: 'set char_convert utf8' }).collect();
    expect(server.requests().at(-1)?.toString()).toBe(
      "print 'sybase_ase_node_csname:%1!', @@client_csname",
    );
    expect(session.charset).toBe('utf8');
    expect(
      (await session.execute({ sql: 'select name', rowMode: 'array' }).collect()).rows,
    ).toEqual([['café']]);
    session.destroy();
  });

  it('keeps the printed charset to itself: not in the result, not to onMessage', async () => {
    const server = new CharsetServer();
    const session = await openSession(config(server));
    const heard: string[] = [];
    session.onMessage = (message) => heard.push(message.message);
    const result = await session.execute({ sql: 'set char_convert utf8' }).collect();
    expect(server.requests().at(-1)?.toString()).toBe(
      "print 'sybase_ase_node_csname:%1!', @@client_csname",
    );
    expect(result.messages).toEqual([]);
    expect(heard).toEqual([]);
    session.destroy();
  });

  it('follows set char_convert with a comment before char_convert', async () => {
    const server = new CharsetServer();
    const session = await openSession(config(server));
    await session.runSql('set char_convert off');
    await session.runSql('set /* x */ char_convert utf8');
    expect(server.requests().at(-1)?.toString()).toBe(
      "print 'sybase_ase_node_csname:%1!', @@client_csname",
    );
    session.destroy();
  });

  it('asks nothing when char_convert is only a word in a comment or a string', async () => {
    const server = new CharsetServer();
    const session = await openSession(config(server));
    await session.runSql("select name -- char_convert\nprint 'char_convert'");
    // The last request is the SQL itself: no print after it.
    expect(server.requests().map(String)).toHaveLength(1);
    session.destroy();
  });

  it('asks nothing after SQL that leaves the charset alone', async () => {
    const server = new CharsetServer();
    const session = await openSession(config(server));
    await session.runSql('select name');
    expect(server.requests().map(String)).toEqual(['select name']);
    session.destroy();
  });

  it('another charset by name: converted by its built-in table', async () => {
    const server = new CharsetServer();
    const session = await openSession(config(server));
    await session.runSql('set char_convert cp850');
    expect(session.charset).toBe('cp850');
    await session.runSql("select 'é'");
    expect(server.requests().at(-1)).toEqual(Buffer.from("select '\x82'", 'latin1'));
    session.destroy();
  });

  it("a charset the driver can't convert closes the session with ECHARSET", async () => {
    const server = new CharsetServer();
    const session = await openSession(config(server));
    expect((await rejection(session.runSql('set char_convert euccns'))).code).toBe('ECHARSET');
    expect(session.state).toBe('closed');
  });
});
