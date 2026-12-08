// The session's request/response channel on its own, over a fake
// transport: one response at a time, ended by a final DONE (03 §5.6); the
// transaction flag it carries; a cancel's attention, acknowledgement and
// probe (03 §8); and the opening policy for a failed login script's
// unasked message (01 §6.4).

import { describe, expect, it } from 'vitest';
import { AseError, type ServerMessage } from '../../../src/errors.ts';
import { PacketType } from '../../../src/protocol/packet.ts';
import type { Packet } from '../../../src/protocol/packet-reader.ts';
import type { Token } from '../../../src/protocol/tokens/decoders.ts';
import { DoneStatus } from '../../../src/protocol/tokens/done.ts';
import {
  createParseContext,
  TokenStreamParser,
} from '../../../src/protocol/tokens/token-stream-parser.ts';
import {
  type ChannelHost,
  type ChannelTransport,
  type OpeningPolicy,
  ResponseChannel,
} from '../../../src/session/response-channel.ts';
import { doneBytes, eedBytes, strictDecoders } from '../../helpers/tokens.ts';

const { MORE, INXACT, ATTN } = DoneStatus;

class FakeTransport implements ChannelTransport {
  closed = false;
  buffered = 0;
  readonly sent: { type: number; payload: string }[] = [];
  readonly calls: string[] = [];
  send(type: number, payload: Uint8Array): void {
    this.sent.push({ type, payload: Buffer.from(payload).toString('latin1') });
  }
  attention(): void {
    this.calls.push('attention');
  }
  resume(): void {
    this.calls.push('resume');
  }
}

function setup(opening?: OpeningPolicy): {
  channel: ResponseChannel;
  transport: FakeTransport;
  events: string[];
  destroyed: AseError[];
} {
  const transport = new FakeTransport();
  const events: string[] = [];
  const destroyed: AseError[] = [];
  const host: ChannelHost = {
    isClosed: () => false,
    closedError: () => new AseError('ECLOSED', 'closed'),
    destroy: (error) => destroyed.push(error),
    envChange: () => events.push('envChange'),
    cancelStarted: () => events.push('cancelStarted'),
    responseEnded: () => events.push('responseEnded'),
    cancelEnded: () => events.push('cancelEnded'),
    language: (sql) => Buffer.from(sql, 'latin1'),
  };
  const parser = new TokenStreamParser<Token>({
    decoders: strictDecoders(),
    context: createParseContext('le'),
  });
  const channel = new ResponseChannel(
    transport,
    parser,
    host,
    { byteOrder: 'le', cancelTimeoutMs: 0 },
    opening,
  );
  return { channel, transport, events, destroyed };
}

/** A packet from the server holding `tokens`. */
function packet(tokens: Buffer[], eom = true, status = 0): Packet {
  const payload = Buffer.concat(tokens);
  return {
    type: PacketType.RESPONSE,
    firstType: PacketType.RESPONSE,
    status: status | (eom ? 1 : 0),
    eom,
    header: Buffer.alloc(8),
    payload,
  };
}

const message = (number: number, severity = 16): Buffer =>
  eedBytes('le', { number, severity, message: `message ${number}` });

describe('ResponseChannel', () => {
  it('sends the message and resolves once a final DONE ends the response', async () => {
    const { channel, transport, events } = setup();
    const tokens: string[] = [];
    const owner = {};
    const response = channel.send(
      PacketType.NORMAL,
      Buffer.from('hi'),
      (token) => tokens.push(token.type),
      undefined,
      owner,
    );
    expect(transport.sent).toEqual([{ type: PacketType.NORMAL, payload: 'hi' }]);
    expect(channel.inFlight(owner)).toBe(true);
    channel.onPacket(packet([doneBytes('le', MORE)], false));
    channel.onPacket(packet([doneBytes('le', INXACT)]));
    await response;
    expect(tokens).toEqual(['DONE', 'DONE']);
    expect(events).toEqual(['responseEnded']);
    expect(channel.inFlight(owner)).toBe(false);
    // The final DONE's flag (03 §8.3).
    expect(channel.inTransaction).toBe(true);
  });

  it('a response that ends without a final DONE is EPROTOCOL', () => {
    const { channel } = setup();
    void channel.send(PacketType.NORMAL, Buffer.alloc(0), () => {}).catch(() => {});
    expect(() => channel.onPacket(packet([doneBytes('le', MORE)]))).toThrow(
      /the response ended with DONE, not a final DONE/,
    );
  });

  it('a packet with no request in flight is EPROTOCOL once the session is open', () => {
    const { channel } = setup();
    expect(() => channel.onPacket(packet([doneBytes('le')]))).toThrow(/no request in flight/);
  });

  it('bytes after the response are EPROTOCOL', () => {
    const { channel, transport } = setup();
    void channel.send(PacketType.NORMAL, Buffer.alloc(0), () => {});
    transport.buffered = 3;
    expect(() => channel.onPacket(packet([doneBytes('le')]))).toThrow(/3 bytes after the response/);
  });

  it('stray bytes before a send destroy the session', async () => {
    const { channel, transport, destroyed } = setup();
    transport.buffered = 2;
    await expect(channel.send(PacketType.NORMAL, Buffer.alloc(0), () => {})).rejects.toMatchObject({
      code: 'ECLOSED',
    });
    expect(destroyed[0]?.message).toMatch(/2 bytes with no request in flight/);
    expect(transport.sent).toEqual([]);
  });

  it('cancel(): attention, the response dropped up to the ack, a probe, then the reason', async () => {
    const { channel, transport, events } = setup();
    const owner = {};
    const tokens: string[] = [];
    const response = channel.send(
      PacketType.NORMAL,
      Buffer.from('q'),
      (token) => tokens.push(token.type),
      undefined,
      owner,
    );
    const reason = new AseError('ECANCEL', 'stop');
    // Another request's cancel does nothing.
    channel.cancel({}, reason);
    expect(transport.calls).toEqual([]);
    channel.cancel(owner, reason);
    expect(transport.calls).toEqual(['attention', 'resume']);
    expect(events).toEqual(['cancelStarted']);
    // The rest of the response is dropped; its acknowledgement ends it.
    channel.onPacket(packet([doneBytes('le', MORE), doneBytes('le', ATTN)]));
    // Then a probe goes out, whose answer puts the connection back in step.
    const probe = transport.sent.at(-1)?.payload ?? '';
    expect(probe).toMatch(/^select @sybase_ase_node_sync_1$/);
    channel.onPacket(
      packet([
        eedBytes('le', {
          number: 137,
          severity: 15,
          message: 'Must declare variable @sybase_ase_node_sync_1',
        }),
        doneBytes('le', DoneStatus.ERROR),
      ]),
    );
    await expect(response).rejects.toMatchObject({ code: 'ECANCEL' });
    expect(tokens).toEqual([]);
    expect(events).toEqual(['cancelStarted', 'responseEnded', 'cancelEnded']);
  });

  it('a DONE with ATTN that no cancel asked for is EPROTOCOL', () => {
    const { channel } = setup();
    void channel.send(PacketType.NORMAL, Buffer.alloc(0), () => {});
    expect(() => channel.onPacket(packet([doneBytes('le', ATTN)]))).toThrow(
      /acknowledged a cancel/,
    );
  });

  it('abandon(): returns how to fail the request in flight', async () => {
    const { channel } = setup();
    const response = channel.send(PacketType.NORMAL, Buffer.alloc(0), () => {});
    const reject = channel.abandon();
    reject?.(new AseError('ECLOSED', 'gone'));
    await expect(response).rejects.toMatchObject({ code: 'ECLOSED' });
    expect(channel.abandon()).toBeUndefined();
  });

  describe('while the session opens (01 §6.4)', () => {
    function opening(): OpeningPolicy & { failed: ServerMessage[] | undefined } {
      const policy = {
        startup: () => [] as ServerMessage[],
        failed: undefined as ServerMessage[] | undefined,
        scriptFailed(messages: ServerMessage[]) {
          policy.failed = messages;
        },
      };
      return policy;
    }

    it('an unasked message holding EED 1638 fails the session as ELOGIN', () => {
      const policy = opening();
      const { channel } = setup(policy);
      expect(channel.isOpening).toBe(true);
      expect(() => channel.onPacket(packet([message(1638)]))).toThrow(
        expect.objectContaining({ code: 'ELOGIN' }),
      );
      expect(policy.failed?.map((m) => m.number)).toEqual([1638]);
    });

    it('a request sent while an unasked message is being read waits for it, unsent, and fails', async () => {
      const policy = opening();
      const { channel, transport } = setup(policy);
      channel.onPacket(packet([message(1638)], false));
      const response = channel.send(PacketType.NORMAL, Buffer.from('q'), () => {});
      expect(transport.sent).toEqual([]);
      const failure = (() => {
        try {
          channel.onPacket(packet([]));
        } catch (error) {
          return error;
        }
      })();
      expect(failure).toMatchObject({ code: 'ELOGIN' });
      // The session's close rejects what waited.
      channel.abandon()?.(new AseError('ECLOSED', 'closed', { cause: failure }));
      await expect(response).rejects.toMatchObject({ code: 'ECLOSED' });
    });

    it('a script failure whose message began while opening is ELOGIN even if the session opened since', () => {
      const policy = opening();
      const { channel } = setup(policy);
      channel.onPacket(packet([message(1638)], false));
      channel.opened();
      expect(() => channel.onPacket(packet([]))).toThrow(
        expect.objectContaining({ code: 'ELOGIN' }),
      );
      expect(policy.failed?.map((m) => m.number)).toEqual([1638]);
    });

    it('once opened(), the same message is EPROTOCOL', () => {
      const { channel } = setup(opening());
      channel.opened();
      expect(channel.isOpening).toBe(false);
      expect(() => channel.onPacket(packet([message(1638)]))).toThrow(/no request in flight/);
    });
  });
});
