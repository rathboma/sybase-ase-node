// The public Connection over a scripted server: what it exposes after
// login, and its 'close' event.

import { describe, expect, it } from 'vitest';
import { type Connection, connect } from '../../src/connection.ts';
import { AseError } from '../../src/errors.ts';
import {
  CANONICAL_CAPABILITIES,
  capabilitiesFromToken,
  RequestCapability,
  ResponseCapability,
} from '../../src/protocol/capabilities.ts';
import { LOGIN_RECORD_LENGTH } from '../../src/protocol/login/login-record.ts';
import { PacketType } from '../../src/protocol/packet.ts';
import { CapabilityKind, type CapabilityToken } from '../../src/protocol/tokens/capability.ts';
import { EnvChangeType } from '../../src/protocol/tokens/envchange.ts';
import { TokenCode } from '../../src/protocol/tokens/index.ts';
import { LoginStatus } from '../../src/protocol/tokens/loginack.ts';
import { FakeServer, serverMessage } from '../helpers/fake-server.ts';
import {
  doneBytes,
  envChangeBytes,
  loginAckBytes,
  parseMessage,
  tokenBytes,
} from '../helpers/tokens.ts';

function fakeServer(): FakeServer {
  return new FakeServer((message) => {
    if (message.type === PacketType.LOGIN) {
      return {
        packets: serverMessage([
          envChangeBytes('le', EnvChangeType.CHARSET, 'utf8', 'iso_1'),
          envChangeBytes('le', EnvChangeType.DATABASE, 'master', 'master'),
          envChangeBytes('le', EnvChangeType.PACKET_SIZE, '4096'),
          loginAckBytes('le', LoginStatus.SUCCEED),
          tokenBytes('le', TokenCode.CAPABILITY, (w) =>
            w.u8(CapabilityKind.REQUEST).u8(1).u8(0b110).u8(CapabilityKind.RESPONSE).u8(1).u8(0),
          ),
          doneBytes('le', 0, 31),
        ]),
      };
    }
    if (message.payload[0] === TokenCode.LOGOUT) {
      return { packets: serverMessage([doneBytes('le')]), close: true };
    }
    return { packets: serverMessage([doneBytes('le')]) };
  });
}

function open(server: FakeServer): Promise<Connection> {
  return connect({ host: 'fake', user: 'u', password: 'p', socket: server.socket });
}

describe('Connection', () => {
  it.each([
    [undefined, false],
    [true, true],
  ])('padFixedLength %s asks for response capability 34: %s', async (padFixedLength, asked) => {
    const server = fakeServer();
    const conn = await connect({
      host: 'fake',
      user: 'u',
      password: 'p',
      socket: server.socket,
      padFixedLength,
    });
    const login = server.received.find((message) => message.type === PacketType.LOGIN);
    const [token] = parseMessage(
      [login?.payload.subarray(LOGIN_RECORD_LENGTH) ?? Buffer.alloc(0)],
      'le',
    );
    const { request, response } = capabilitiesFromToken(token as CapabilityToken);
    expect(request).toEqual(CANONICAL_CAPABILITIES.request);
    expect(response.has(ResponseCapability.RES_NOSTRIPBLANKS)).toBe(asked);
    expect(response.size).toBe(CANONICAL_CAPABILITIES.response.size + (asked ? 1 : 0));
    await conn.close();
  });

  it('exposes what the login established', async () => {
    const conn = await open(fakeServer());
    expect(conn.state).toBe('ready');
    expect(conn.spid).toBe(31);
    expect(conn.serverInfo).toEqual({ name: 'ASE', version: '16.0.3.2', tdsVersion: '5.0.0.0' });
    expect(conn.database).toBe('master');
    expect(conn.charset).toBe('utf8');
    expect(conn.packetSize).toBe(4096);
    expect([...conn.serverCapabilities.request]).toEqual([
      RequestCapability.REQ_LANG,
      RequestCapability.REQ_RPC,
    ]);
    expect(conn.serverCapabilities.response.size).toBe(0);
    await conn.close();
    expect(conn.state).toBe('closed');
  });

  it("emits 'close' without an error after close()", async () => {
    const conn = await open(fakeServer());
    const events: unknown[] = [];
    conn.on('close', (error) => events.push(error));
    await conn.close();
    expect(events).toEqual([undefined]);
  });

  it("emits 'close' with ECLOSED when the server drops the connection", async () => {
    const server = fakeServer();
    const conn = await open(server);
    const closed = new Promise((resolve) => conn.once('close', resolve));
    server.send([], true);
    expect(await closed).toMatchObject({ code: 'ECLOSED' });
    expect(conn.state).toBe('closed');
  });

  it('destroy(reason) closes with ECLOSED, the reason as its cause', async () => {
    const server = fakeServer();
    const conn = await open(server);
    const events: unknown[] = [];
    conn.on('close', (error) => events.push(error));
    const reason = new Error('the user hit stop');
    conn.destroy(reason);
    expect(events).toHaveLength(1);
    expect(events[0]).toBeInstanceOf(AseError);
    expect(events[0]).toMatchObject({ code: 'ECLOSED', cause: reason });
    expect(server.stream.destroyed).toBe(true);
    // Idempotent, and close() after it resolves.
    conn.destroy();
    await conn.close();
    expect(events).toHaveLength(1);
  });

  it('destroy() passes an AseError through, and none for no reason', async () => {
    const first = await open(fakeServer());
    const reason = new AseError('ETIMEOUT', 'request timed out');
    const heard = new Promise((resolve) => first.once('close', resolve));
    first.destroy(reason);
    expect(await heard).toBe(reason);

    const second = await open(fakeServer());
    const none = new Promise((resolve) => second.once('close', resolve));
    second.destroy();
    expect(await none).toBeUndefined();
  });

  it('closes on `await using`', async () => {
    const server = fakeServer();
    {
      await using conn = await open(server);
      expect(conn.state).toBe('ready');
    }
    expect(server.received.at(-1)?.payload[0]).toBe(TokenCode.LOGOUT);
    expect(server.stream.destroyed).toBe(true);
  });
});
