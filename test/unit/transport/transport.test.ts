// The transport's pause and resume (ARCHITECTURE "Transport", M6.1): reading
// stops between packets, the packets already received wait, and so does
// the news of the stream's end, but not a socket error. And the attention
// packet (M6.2), which goes out whole after the message before it.

import { Duplex } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { DebugEvent } from '../../../src/diagnostics.ts';
import type { AseError } from '../../../src/errors.ts';
import { PacketType } from '../../../src/protocol/packet.ts';
import type { Packet } from '../../../src/protocol/packet-reader.ts';
import { PacketWriter } from '../../../src/protocol/packet-writer.ts';
import { Transport } from '../../../src/transport/transport.ts';

/** One message of `packets` 512-byte packets, the bytes of each its index. */
function message(packets: number): Buffer[] {
  const payload = Buffer.alloc(504 * packets);
  for (let i = 0; i < packets; i++) payload.fill(i, i * 504, (i + 1) * 504);
  return new PacketWriter(512).encode(PacketType.RESPONSE, payload);
}

interface Harness {
  readonly stream: Duplex;
  readonly transport: Transport;
  /** The first payload byte of each packet handed over: its index in {@link message}. */
  readonly received: number[];
  readonly closed: (AseError | undefined)[];
}

/** A transport over a stream the test pushes to; `onPacket` runs after each packet is recorded. */
function harness(onPacket?: (packet: Packet, transport: Transport) => void): Harness {
  const stream = new Duplex({
    read() {},
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const received: number[] = [];
  const closed: (AseError | undefined)[] = [];
  const transport: Transport = new Transport(stream, {
    packet(packet) {
      received.push(packet.payload[0] as number);
      onPacket?.(packet, transport);
    },
    closed(error) {
      closed.push(error);
    },
  });
  return { stream, transport, received, closed };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('Transport pause() and resume()', () => {
  it('pausing in a packet handler holds the packets after it, and pauses the stream', async () => {
    const h = harness((packet, transport) => {
      if (packet.payload[0] === 0) transport.pause();
    });
    h.stream.push(Buffer.concat(message(3)));
    await tick();
    expect(h.received).toEqual([0]);
    expect(h.transport.paused).toBe(true);
    expect(h.stream.isPaused()).toBe(true);

    h.transport.resume();
    expect(h.received).toEqual([0, 1, 2]);
    expect(h.transport.paused).toBe(false);
    expect(h.stream.isPaused()).toBe(false);
  });

  it('holds what arrives while paused, then hands it over in order', async () => {
    const h = harness();
    h.transport.pause();
    for (const packet of message(4)) h.stream.push(packet);
    await tick();
    expect(h.received).toEqual([]);
    h.transport.resume();
    await tick();
    expect(h.received).toEqual([0, 1, 2, 3]);
  });

  it('a handler that pauses again during resume() stops the handing over there', async () => {
    let pauses = 0;
    const h = harness((_packet, transport) => {
      transport.pause();
      pauses++;
    });
    h.stream.push(Buffer.concat(message(3)));
    await tick();
    expect(h.received).toEqual([0]);
    h.transport.resume();
    expect(h.received).toEqual([0, 1]);
    expect(h.stream.isPaused()).toBe(true);
    h.transport.resume();
    h.transport.resume();
    expect(h.received).toEqual([0, 1, 2]);
    expect(pauses).toBe(3);
  });

  it('a resume() from a packet handler leaves the handing over to the loop running', async () => {
    const order: string[] = [];
    const h = harness((packet, transport) => {
      order.push(`start ${packet.payload[0]}`);
      transport.pause();
      transport.resume();
      order.push(`end ${packet.payload[0]}`);
    });
    h.stream.push(Buffer.concat(message(2)));
    await tick();
    expect(order).toEqual(['start 0', 'end 0', 'start 1', 'end 1']);
    expect(h.transport.paused).toBe(false);
  });

  it('pause() and resume() are idempotent, and do nothing once closed', async () => {
    const h = harness();
    h.transport.resume();
    h.transport.pause();
    h.transport.pause();
    expect(h.transport.paused).toBe(true);
    h.transport.destroy();
    h.transport.resume();
    h.transport.pause();
    expect(h.closed).toEqual([]);
  });

  it('the end of the stream waits for the packets held before it', async () => {
    const h = harness((packet, transport) => {
      if (packet.payload[0] === 0) transport.pause();
    });
    h.stream.push(Buffer.concat(message(3)));
    h.stream.push(null);
    await tick();
    await tick();
    expect(h.received).toEqual([0]);
    expect(h.closed).toEqual([]);

    h.transport.resume();
    expect(h.received).toEqual([0, 1, 2]);
    expect(h.closed).toEqual([undefined]);
    expect(h.transport.closed).toBe(true);
  });

  it('an end in the middle of a message, once resumed: ECLOSED, the framing error its cause', async () => {
    const h = harness((packet, transport) => {
      if (packet.payload[0] === 0) transport.pause();
    });
    const packets = message(3);
    h.stream.push(Buffer.concat(packets.slice(0, 2)));
    h.stream.push(null);
    await tick();
    await tick();
    expect(h.closed).toEqual([]);
    h.transport.resume();
    expect(h.received).toEqual([0, 1]);
    expect(h.closed).toHaveLength(1);
    expect(h.closed[0]).toMatchObject({ code: 'ECLOSED', cause: { code: 'EPROTOCOL' } });
    expect(h.closed[0]?.message).toMatch(/part-way through a message \(.*inside a message/);
  });

  it('a socket error while paused is reported at once', async () => {
    const h = harness((_packet, transport) => transport.pause());
    h.stream.push(Buffer.concat(message(3)));
    await tick();
    h.stream.destroy(new Error('reset'));
    await tick();
    expect(h.received).toEqual([0]);
    expect(h.closed).toHaveLength(1);
    expect(h.closed[0]).toMatchObject({ code: 'ESOCKET' });
    h.transport.resume();
    expect(h.received).toEqual([0]);
  });

  it('a packet handler that throws while resuming closes the transport with its error', async () => {
    let first = true;
    const h = harness((_packet, transport) => {
      if (first) {
        first = false;
        transport.pause();
        return;
      }
      throw new Error('bad token');
    });
    h.stream.push(Buffer.concat(message(2)));
    await tick();
    h.transport.resume();
    expect(h.closed).toHaveLength(1);
    expect(h.closed[0]).toMatchObject({ code: 'EPROTOCOL' });
    expect(h.closed[0]?.message).toMatch(/bad token/);
  });
});

describe('Transport attention()', () => {
  /** A transport whose stream records what is written to it. */
  function written(): { transport: Transport; chunks: Buffer[]; events: DebugEvent[] } {
    const chunks: Buffer[] = [];
    const events: DebugEvent[] = [];
    const stream = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk);
        callback();
      },
    });
    const handler = { packet() {}, closed() {} };
    const transport = new Transport(stream, handler, (event) => events.push(event));
    return { transport, chunks, events };
  }

  it('writes the header-only packet: type 6, status ATTN|EOM, length 8 (01 §10)', async () => {
    const { transport, chunks, events } = written();
    transport.attention();
    await tick();
    expect(Buffer.concat(chunks).toString('hex')).toBe('0605000800000000');
    expect(events).toEqual([{ kind: 'packet', dir: 'c2s', bytes: chunks[0] }]);
  });

  it('follows the whole message before it, never between two of its packets', async () => {
    const { transport, chunks } = written();
    const payload = Buffer.alloc(504 * 3, 1);
    transport.send(PacketType.NORMAL, payload);
    transport.attention();
    await tick();
    const bytes = Buffer.concat(chunks);
    const request = Buffer.concat(new PacketWriter(512).encode(PacketType.NORMAL, payload));
    expect(bytes.subarray(0, request.length)).toEqual(request);
    expect(bytes.subarray(request.length).toString('hex')).toBe('0605000800000000');
  });

  it('a hook that asks for it on hearing a packet gets it after the whole message all the same', async () => {
    const chunks: Buffer[] = [];
    const stream = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk);
        callback();
      },
    });
    let heard = 0;
    const transport: Transport = new Transport(stream, { packet() {}, closed() {} }, (event) => {
      if (event.kind === 'packet' && heard++ === 0) transport.attention();
    });
    const payload = Buffer.alloc(504 * 3, 1);
    transport.send(PacketType.NORMAL, payload);
    await tick();
    const request = Buffer.concat(new PacketWriter(512).encode(PacketType.NORMAL, payload));
    const bytes = Buffer.concat(chunks);
    expect(bytes.subarray(0, request.length)).toEqual(request);
    expect(bytes.subarray(request.length).toString('hex')).toBe('0605000800000000');
    // The hook heard the request's three packets, and the attention as it went.
    expect(heard).toBe(4);
  });

  it('throws ECLOSED once the transport is closed', () => {
    const { transport } = written();
    transport.destroy();
    expect(() => transport.attention()).toThrow(/the connection is closed/);
  });
});
