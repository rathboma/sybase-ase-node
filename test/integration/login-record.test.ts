// The login message against the live server (docs/protocol/01 §4-§7): the
// server's first answer to our record and the canonical capabilities. The
// whole login, negotiation included, is the session layer's (M2.4); this
// only checks what the server makes of the bytes we send.

import { connect } from 'node:net';
import { expect, it } from 'vitest';
import {
  CANONICAL_CAPABILITIES,
  capabilitiesFromToken,
  RequestCapability,
} from '../../src/protocol/capabilities.ts';
import {
  encodeLoginMessage,
  type LoginRecordOptions,
} from '../../src/protocol/login/login-record.ts';
import { PacketType } from '../../src/protocol/packet.ts';
import { PacketReader } from '../../src/protocol/packet-reader.ts';
import { PacketWriter } from '../../src/protocol/packet-writer.ts';
import { TOKEN_DECODERS, type Token } from '../../src/protocol/tokens/decoders.ts';
import { EnvChangeType } from '../../src/protocol/tokens/envchange.ts';
import { LoginStatus, loginStatus } from '../../src/protocol/tokens/loginack.ts';
import { MsgId } from '../../src/protocol/tokens/msg.ts';
import {
  createParseContext,
  TokenStreamParser,
} from '../../src/protocol/tokens/token-stream-parser.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

/** Sends our login message and returns the tokens of the server's first response message. */
async function firstResponse(options: Omit<LoginRecordOptions, 'user'>): Promise<Token[]> {
  const { host, port, user } = serverConfig;
  const socket = connect({ host, port });
  const packets = new PacketReader();
  const parser = new TokenStreamParser({
    decoders: TOKEN_DECODERS,
    context: createParseContext('le'),
  });
  const tokens: Token[] = [];
  try {
    return await new Promise<Token[]>((resolve, reject) => {
      socket.once('error', reject);
      socket.once('close', () => reject(new Error('the server closed before EOM')));
      socket.once('connect', () => {
        const message = encodeLoginMessage({ user, ...options });
        for (const packet of new PacketWriter().encode(PacketType.LOGIN, message)) {
          socket.write(packet);
        }
      });
      socket.on('data', (chunk: Buffer) => {
        try {
          packets.push(chunk);
          for (let packet = packets.next(); packet !== undefined; packet = packets.next()) {
            parser.push(packet.payload);
            for (let token = parser.next(); token !== undefined; token = parser.next()) {
              tokens.push(token);
            }
            if (packet.eom) {
              parser.endMessage();
              resolve(tokens);
            }
          }
        } catch (error) {
          reject(error);
        }
      });
    });
  } finally {
    socket.destroy();
  }
}

function only<T extends Token['type']>(tokens: Token[], type: T): Extract<Token, { type: T }> {
  const found = tokens.filter((t): t is Extract<Token, { type: T }> => t.type === type);
  expect(found).toHaveLength(1);
  return found[0] as Extract<Token, { type: T }>;
}

describeIntegration('the login record, live', () => {
  it('logs in with a plaintext password and the canonical capabilities', async () => {
    const tokens = await firstResponse({ password: serverConfig.password });
    expect(loginStatus(only(tokens, 'LOGINACK'))).toBe(LoginStatus.SUCCEED);

    // The server only clears bits (01 §5.1), and grants the ones the data
    // layer depends on (02 §6).
    const granted = capabilitiesFromToken(only(tokens, 'CAPABILITY'));
    for (const kind of ['request', 'response'] as const) {
      expect([...granted[kind]].filter((bit) => !CANONICAL_CAPABILITIES[kind].has(bit))).toEqual(
        [],
      );
    }
    const R = RequestCapability;
    for (const bit of [R.WIDETABLE, R.DATA_INT8, R.DATA_LCHAR, R.REQ_SRVPKTSIZE]) {
      expect(granted.request.has(bit), `request bit ${bit}`).toBe(true);
    }

    // utf8 by default (D3); no language asked for, yet one is reported (D21).
    const changes = tokens.flatMap((t) => (t.type === 'ENVCHANGE' ? t.changes : []));
    const charset = changes.find((c) => c.kind === EnvChangeType.CHARSET);
    expect(charset?.newValue).toBe('utf8');
    const language = changes.find((c) => c.kind === EnvChangeType.LANGUAGE);
    expect(language?.newValue).toMatch(/^\w+$/);
  });

  it('is refused with a wrong password: LOGINACK(FAIL) and EED 4002', async () => {
    const tokens = await firstResponse({ password: `${serverConfig.password}-wrong` });
    expect(loginStatus(only(tokens, 'LOGINACK'))).toBe(LoginStatus.FAIL);
    expect(tokens.filter((t) => t.type === 'EED').map((t) => t.number)).toContain(4002);
  });

  it('asks to negotiate an encrypted password, which the server offers as ENCRYPT3', async () => {
    const tokens = await firstResponse({ encryptPassword: true });
    expect(loginStatus(only(tokens, 'LOGINACK'))).toBe(LoginStatus.NEGOTIATE);
    expect(only(tokens, 'MSG').id).toBe(MsgId.SEC_ENCRYPT3);
  });
});
