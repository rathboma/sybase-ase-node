import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PacketReader } from '../../../src/protocol/packet-reader.ts';
import { PacketWriter } from '../../../src/protocol/packet-writer.ts';
import { type CaptureMessage, listCaptures, loadCapture } from '../../helpers/captures.ts';

const hex = (packets: readonly Buffer[]): string[] => packets.map((p) => p.toString('hex'));

function defined<T>(value: T | undefined): T {
  expect(value).toBeDefined();
  return value as T;
}

/** The capture's client messages that span several packets. */
function multiPacket(file: string): CaptureMessage[] {
  return loadCapture(file).messages.c2s.filter((m) => m.packets.length > 1);
}

describe('PacketWriter against the wire captures', () => {
  it("reproduces the packets of jConnect's lob request (2048-byte packets)", () => {
    // A TDS_DYNAMIC execute with a 5000-char text parameter: 3 full packets
    // and a short one with EOM, at the negotiated 2048.
    const request = defined(multiPacket('jconnect/lob')[1]);
    expect(request.packets.map((p) => p.length)).toEqual([2048, 2048, 2048, 1986]);
    const packets = new PacketWriter(2048).encode(request.type, request.payload);
    expect(hex(packets)).toEqual(hex(request.packets.map((p) => p.bytes)));
  });

  it.each(['isql/select1', 'jconnect/lob', 'jtds/lob'])(
    'reproduces the login packets of %s (512-byte packets)',
    (file) => {
      const login = defined(multiPacket(file)[0]);
      expect(login.type).toBe(0x02);
      const packets = new PacketWriter().encode(0x02, login.payload);
      expect(hex(packets)).toEqual(hex(login.packets.map((p) => p.bytes)));
    },
  );

  it.each(listCaptures())('reproduces every client message of %s byte for byte', (file) => {
    for (const message of loadCapture(file).messages.c2s) {
      if (message.type === 0x06) continue; // attention: see attention()
      const [first] = message.packets;
      // Clients fill their packets, so a split message shows the send size.
      // An unsplit one fits in any size from its own length up.
      const size =
        message.packets.length > 1 ? (first?.length ?? 0) : Math.max(512, first?.length ?? 0);
      const packets = new PacketWriter(size).encode(message.type, message.payload);
      expect(hex(packets)).toEqual(hex(message.packets.map((p) => p.bytes)));
    }
  });

  it.each(['jconnect/cancel', 'jtds/cancel'])('matches the attention packet of %s', (file) => {
    const attention = loadCapture(file).messages.c2s.find((m) => m.type === 0x06);
    // jTDS sends status 0x01 (EOM only); we send ATTN|EOM like AdoNetCore (01 §10).
    expect(attention?.packets[0]?.bytes.toString('hex')).toMatch(/^060[15]000800000000$/);
    expect(new PacketWriter().attention().toString('hex')).toBe('0605000800000000');
  });
});

describe('PacketWriter', () => {
  it('sends the logout token in one packet (01 §9)', () => {
    expect(hex(new PacketWriter(2048).encode(0x0f, Buffer.from([0x71, 0x00])))).toEqual([
      '0f01000a000000007100',
    ]);
  });

  it('sends an empty payload as one header-only packet with EOM', () => {
    expect(hex(new PacketWriter().encode(0x0f, Buffer.alloc(0)))).toEqual(['0f01000800000000']);
  });

  it('sets EOM on a last packet that is exactly full', () => {
    const payload = Buffer.alloc(2 * (16 - 8), 0xab);
    const packets = new PacketWriter(16).encode(0x0f, payload);
    expect(hex(packets)).toEqual([
      `0f00001000000000${'ab'.repeat(8)}`,
      `0f01001000000000${'ab'.repeat(8)}`,
    ]);
  });

  it('starts at 512 and splits at the current size', () => {
    const writer = new PacketWriter();
    expect(writer.packetSize).toBe(512);
    const payload = Buffer.alloc(1500, 1);
    expect(writer.encode(0x0f, payload).map((p) => p.length)).toEqual([512, 512, 500]);
    writer.packetSize = 2048;
    expect(writer.encode(0x0f, payload).map((p) => p.length)).toEqual([1508]);
  });

  it('copies the payload', () => {
    const payload = Buffer.from('0102', 'hex');
    const [only] = new PacketWriter().encode(0x0f, payload);
    payload[0] = 0xff;
    expect(only?.toString('hex')).toBe('0f01000a000000000102');
  });

  it('validates the packet size and type', () => {
    const writer = new PacketWriter();
    for (const bad of [8, 0x10000, 1024.5, Number.NaN]) {
      expect(() => {
        writer.packetSize = bad;
      }).toThrow(RangeError);
    }
    expect(writer.packetSize).toBe(512);
    expect(() => new PacketWriter(0)).toThrow(RangeError);
    expect(() => writer.encode(0x100, Buffer.alloc(1))).toThrow(RangeError);
    expect(new PacketWriter(9).encode(0x0f, Buffer.from('0102', 'hex'))).toHaveLength(2);
    expect(new PacketWriter(0xffff).packetSize).toBe(0xffff);
  });

  it('never exceeds the packet size, and PacketReader reads back the message', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 9, max: 600 }),
        fc.uint8Array({ maxLength: 3000 }),
        fc.integer({ min: 0, max: 255 }),
        (size, payload, type) => {
          const packets = new PacketWriter(size).encode(type, payload);
          const room = size - 8;
          expect(packets).toHaveLength(Math.max(1, Math.ceil(payload.length / room)));
          for (const [i, p] of packets.entries()) {
            const last = i === packets.length - 1;
            expect(p.length).toBeLessThanOrEqual(size);
            if (!last) expect(p.length).toBe(size);
            expect(p.readUInt16BE(2)).toBe(p.length);
            expect(p[1]).toBe(last ? 0x01 : 0x00);
          }

          const reader = new PacketReader(size);
          for (const p of packets) reader.push(p);
          const read = [];
          for (let p = reader.next(); p !== undefined; p = reader.next()) read.push(p);
          reader.end();
          expect(read.map((p) => p.firstType)).toEqual(packets.map(() => type));
          expect(read.at(-1)?.eom).toBe(true);
          expect(Buffer.concat(read.map((p) => p.payload))).toEqual(Buffer.from(payload));
        },
      ),
    );
  });
});
