// The transport's pause and resume (ARCHITECTURE "Transport", M6.1): reading
// stops between packets, the packets already received wait, and so does
// the news of the stream's end, but not a socket error.

import { Duplex } from 'node:stream';
import { describe, expect, it } from 'vitest';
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

  it('an end in the middle of a message, once resumed: EPROTOCOL', async () => {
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
    expect(h.closed[0]).toMatchObject({ code: 'EPROTOCOL' });
    expect(h.closed[0]?.message).toMatch(/inside a message/);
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
