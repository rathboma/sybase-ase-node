import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AseError } from '../../../src/errors.ts';
import { type Packet, PacketReader } from '../../../src/protocol/packet-reader.ts';
import { type Direction, listCaptures, loadCapture } from '../../helpers/captures.ts';
import { drainAll, parseAllSplits } from '../../helpers/chunked.ts';

/** A packet as hex: header fields, then the payload. */
function packet(type: number, status: number, payloadHex = '', length?: number): string {
  const total = length ?? 8 + payloadHex.length / 2;
  const header = Buffer.from([type, status, total >> 8, total & 0xff, 0, 0, 0, 0]);
  return header.toString('hex') + payloadHex;
}

/** Packets as plain objects, so runs over different chunkings compare equal. */
function plain(
  p: Packet,
): Omit<Packet, 'header' | 'payload'> & { header: string; payload: string } {
  return { ...p, header: p.header.toString('hex'), payload: p.payload.toString('hex') };
}

function readAll(input: Buffer | string, maxPacketSize?: number): ReturnType<typeof plain>[] {
  const bytes = typeof input === 'string' ? Buffer.from(input, 'hex') : input;
  const run = drainAll(() => new PacketReader(maxPacketSize));
  return parseAllSplits(bytes, (chunks) => run(chunks).map(plain));
}

/** Feeds `chunks`, drains every packet, then ends the stream. */
function readStream(chunks: readonly Buffer[], maxPacketSize?: number): Packet[] {
  const reader = new PacketReader(maxPacketSize);
  const packets: Packet[] = [];
  for (const chunk of chunks) {
    reader.push(chunk);
    for (let p = reader.next(); p !== undefined; p = reader.next()) packets.push(p);
  }
  reader.end();
  return packets;
}

interface Message {
  type: number;
  types: number[];
  payload: string;
}

/** Joins packets into messages the way a consumer does: payloads up to EOM. */
function messagesOf(packets: readonly Packet[]): Message[] {
  const messages: Message[] = [];
  let parts: Packet[] = [];
  for (const p of packets) {
    parts.push(p);
    if (!p.eom) continue;
    expect(parts.every((part) => part.firstType === parts[0]?.type)).toBe(true);
    messages.push({
      type: p.firstType,
      types: parts.map((part) => part.type),
      payload: Buffer.concat(parts.map((part) => part.payload)).toString('hex'),
    });
    parts = [];
  }
  expect(parts).toEqual([]);
  return messages;
}

function chunksAt(stream: Buffer, cuts: readonly number[]): Buffer[] {
  const points = [...new Set(cuts.map((c) => c % (stream.length + 1)))].sort((a, b) => a - b);
  const chunks: Buffer[] = [];
  let from = 0;
  for (const at of [...points, stream.length]) {
    chunks.push(Buffer.from(stream.subarray(from, at)));
    from = at;
  }
  return chunks;
}

function expectProtocolError(fn: () => unknown, message: RegExp): AseError {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(AseError);
  expect((thrown as AseError).code).toBe('EPROTOCOL');
  expect((thrown as AseError).message).toMatch(message);
  return thrown as AseError;
}

describe('PacketReader over the wire captures', () => {
  const cases = listCaptures().flatMap((file) =>
    (['c2s', 's2c'] as Direction[]).map((dir) => [file, dir] as const),
  );

  it.each(cases)('%s %s: same messages as the fixture loader, however chunked', (file, dir) => {
    const capture = loadCapture(file);
    const stream = Buffer.concat(capture.packets.filter((p) => p.dir === dir).map((p) => p.bytes));
    const expected: Message[] = capture.messages[dir].map((m) => ({
      type: m.type,
      types: m.packets.map((p) => p.type),
      payload: m.payload.toString('hex'),
    }));

    // Every capture negotiated 2048 (or kept 512), and no packet in either
    // direction is longer, so the limit the connection sets after login
    // would never trip on them (01 §3).
    const whole = readStream([stream], 2048);
    expect(whole.map((p) => p.status)).toEqual(
      capture.packets.filter((p) => p.dir === dir).map((p) => p.status),
    );
    expect(messagesOf(whole)).toEqual(expected);

    const bytewise = Array.from({ length: stream.length }, (_, i) => stream.subarray(i, i + 1));
    expect(messagesOf(readStream(bytewise))).toEqual(expected);

    fc.assert(
      fc.property(fc.array(fc.nat(), { maxLength: 40 }), (cuts) => {
        expect(messagesOf(readStream(chunksAt(stream, cuts)))).toEqual(expected);
      }),
      { numRuns: 10 },
    );
  });

  it('gives the type of the first packet to every packet of the message', () => {
    // The password-negotiation response starts as 0x04 and continues as 0x0F (01 §2.1).
    const capture = loadCapture('isql/encrypted-password');
    const stream = Buffer.concat(
      capture.packets.filter((p) => p.dir === 's2c').map((p) => p.bytes),
    );
    const [first, second] = readStream([stream]);
    expect([first?.type, first?.firstType, first?.eom]).toEqual([0x04, 0x04, false]);
    expect([second?.type, second?.firstType, second?.eom]).toEqual([0x0f, 0x04, true]);
  });
});

describe('PacketReader', () => {
  it('reads packets across every split', () => {
    const input =
      packet(0x04, 0x00, 'e30d00') +
      packet(0x0f, 0x01, 'fd00') +
      packet(0x0f, 0x01) +
      packet(0x04, 0x03, '0102');
    const header = (hex: string): string => hex.slice(0, 16);
    expect(readAll(input)).toStrictEqual([
      {
        type: 0x04,
        firstType: 0x04,
        status: 0x00,
        eom: false,
        header: header(packet(0x04, 0x00, 'e30d00')),
        payload: 'e30d00',
      },
      {
        type: 0x0f,
        firstType: 0x04,
        status: 0x01,
        eom: true,
        header: header(packet(0x0f, 0x01, 'fd00')),
        payload: 'fd00',
      },
      {
        type: 0x0f,
        firstType: 0x0f,
        status: 0x01,
        eom: true,
        header: header(packet(0x0f, 0x01)),
        payload: '',
      },
      {
        type: 0x04,
        firstType: 0x04,
        status: 0x03,
        eom: true,
        header: header(packet(0x04, 0x03, '0102')),
        payload: '0102',
      },
    ]);
  });

  it('accepts the largest packet the header can describe', () => {
    const bytes = Buffer.alloc(0xffff, 0xab);
    bytes.write(packet(0x04, 0x01, '', 0xffff), 'hex');
    const [only] = readStream([bytes.subarray(0, 1000), bytes.subarray(1000)]);
    expect(only?.payload).toEqual(bytes.subarray(8));
  });

  it('ignores the channel, packet number and window bytes, but keeps them in the header', () => {
    expect(readAll('0401000a01020304abcd')).toStrictEqual([
      {
        type: 0x04,
        firstType: 0x04,
        status: 0x01,
        eom: true,
        header: '0401000a01020304',
        payload: 'abcd',
      },
    ]);
  });

  it('tracks whether it is inside a message', () => {
    const reader = new PacketReader();
    expect(reader.inMessage).toBe(false);
    reader.push(Buffer.from(packet(0x04, 0x00, 'aa') + packet(0x04, 0x01, 'bb'), 'hex'));
    reader.next();
    expect(reader.inMessage).toBe(true);
    reader.next();
    expect(reader.inMessage).toBe(false);
  });

  it('returns a view of the pushed chunk when the payload lies within it', () => {
    const chunk = Buffer.from(packet(0x04, 0x01, '010203'), 'hex');
    const reader = new PacketReader();
    reader.push(chunk);
    const p = reader.next();
    expect(p?.payload.buffer).toBe(chunk.buffer);
    expect(p?.payload.byteOffset).toBe(chunk.byteOffset + 8);
    expect(p?.header.buffer).toBe(chunk.buffer);
    expect(p?.header.byteOffset).toBe(chunk.byteOffset);
  });

  it('returns undefined until a packet is complete', () => {
    const bytes = Buffer.from(packet(0x04, 0x01, 'aabb'), 'hex');
    const reader = new PacketReader();
    for (let i = 0; i < bytes.length - 1; i++) {
      reader.push(bytes.subarray(i, i + 1));
      expect(reader.next()).toBeUndefined();
    }
    reader.push(bytes.subarray(-1));
    expect(reader.next()?.payload.toString('hex')).toBe('aabb');
    expect(reader.next()).toBeUndefined();
  });

  describe('malformed headers give EPROTOCOL as soon as the header is in', () => {
    it.each([0, 1, 7])('length %i', (length) => {
      const input = packet(0x04, 0x01, '', 8) + packet(0x04, 0x01, '', length);
      expect(() => readAll(`${input}ffff`)).toThrow(
        `bad packet at byte 8 (type 0x04): length ${length} is shorter than the 8-byte header`,
      );
    });

    it('a length over maxPacketSize', () => {
      const input = packet(0x04, 0x00, '', 2049) + 'ab'.repeat(20);
      expect(() => readAll(input, 2048)).toThrow(
        'bad packet at byte 0 (type 0x04): length 2049 is over the 2048-byte packet size',
      );
      expect(readAll(packet(0x04, 0x01, 'ab'.repeat(2040)), 2048)).toHaveLength(1);
    });

    it.each([
      ['SEAL', 0x11],
      ['ENCRYPT', 0x21],
      ['SYMENCRYPT', 0x40],
    ])('status %s', (_, status) => {
      expect(() => readAll(packet(0x04, status, 'abcd'))).toThrow(
        /status 0x[0-9a-f]{2} marks an encrypted body .* not supported/,
      );
    });

    it('and every later call throws the same error', () => {
      const reader = new PacketReader();
      reader.push(Buffer.from(packet(0x04, 0x01, '', 3), 'hex'));
      const first = expectProtocolError(() => reader.next(), /length 3/);
      reader.push(Buffer.from(packet(0x04, 0x01, 'abcd'), 'hex'));
      expect(expectProtocolError(() => reader.next(), /length 3/)).toBe(first);
      expect(expectProtocolError(() => reader.end(), /length 3/)).toBe(first);
    });
  });

  describe('end()', () => {
    it('is quiet after whole messages', () => {
      expect(readStream([Buffer.from(packet(0x04, 0x01, 'ab'), 'hex')])).toHaveLength(1);
      expect(readStream([])).toEqual([]);
    });

    it('throws EPROTOCOL part-way through a header', () => {
      const bytes = Buffer.from(`${packet(0x04, 0x01, 'ab')}0401`, 'hex');
      expectProtocolError(
        () => readStream([bytes]),
        /^stream ended at byte 9, 2 bytes into a packet header$/,
      );
    });

    it('throws EPROTOCOL part-way through a payload', () => {
      const bytes = Buffer.from(packet(0x04, 0x01, 'aabbccdd'), 'hex').subarray(0, 10);
      expectProtocolError(
        () => readStream([bytes]),
        /^stream ended at byte 0, 10 bytes into a 12-byte packet$/,
      );
    });

    it('throws EPROTOCOL between the packets of a message', () => {
      const bytes = Buffer.from(packet(0x04, 0x00, 'aa'), 'hex');
      expectProtocolError(
        () => readStream([bytes]),
        /^stream ended at byte 9, inside a message: its last packet had no EOM$/,
      );
    });
  });

  it('validates maxPacketSize', () => {
    const reader = new PacketReader();
    expect(reader.maxPacketSize).toBe(0xffff);
    reader.maxPacketSize = 512;
    expect(reader.maxPacketSize).toBe(512);
    for (const bad of [7, 0x10000, 512.5, Number.NaN]) {
      expect(() => {
        reader.maxPacketSize = bad;
      }).toThrow(RangeError);
    }
    expect(() => new PacketReader(4)).toThrow(RangeError);
  });

  describe('robustness', () => {
    const fixture = (() => {
      const capture = loadCapture('jconnect/lob');
      const s2c = capture.packets.filter((p) => p.dir === 's2c');
      return { stream: Buffer.concat(s2c.map((p) => p.bytes)), packets: s2c };
    })();

    it('a truncated capture ends with EPROTOCOL unless cut at a message boundary', () => {
      const boundaries = new Set<number>([0]);
      let at = 0;
      for (const p of fixture.packets) {
        at += p.length;
        if (p.status & 0x01) boundaries.add(at);
      }
      fc.assert(
        fc.property(fc.integer({ min: 0, max: fixture.stream.length }), (cut) => {
          const truncated = fixture.stream.subarray(0, cut);
          if (boundaries.has(cut)) expect(() => readStream([truncated])).not.toThrow();
          else expectProtocolError(() => readStream([truncated]), /^stream ended at byte \d+/);
        }),
      );
    });

    it('junk gives packets or EPROTOCOL, never anything else, and never hangs', () => {
      fc.assert(
        fc.property(
          fc.uint8Array({ maxLength: 300 }),
          fc.array(fc.nat(), { maxLength: 10 }),
          fc.integer({ min: 8, max: 0xffff }),
          (junk, cuts, maxPacketSize) => {
            try {
              const packets = readStream(chunksAt(Buffer.from(junk), cuts), maxPacketSize);
              expect(packets.reduce((n, p) => n + 8 + p.payload.length, 0)).toBe(junk.length);
            } catch (error) {
              expect(error).toBeInstanceOf(AseError);
              expect((error as AseError).code).toBe('EPROTOCOL');
            }
          },
        ),
      );
    });

    it('a corrupted capture gives packets or EPROTOCOL, never anything else', () => {
      fc.assert(
        fc.property(fc.nat(), fc.integer({ min: 0, max: 255 }), (pick, value) => {
          const corrupted = Buffer.from(fixture.stream);
          corrupted[pick % corrupted.length] = value;
          try {
            readStream([corrupted]);
          } catch (error) {
            expect(error).toBeInstanceOf(AseError);
            expect((error as AseError).code).toBe('EPROTOCOL');
          }
        }),
      );
    });
  });
});
