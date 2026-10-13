import { describe, expect, it } from 'vitest';
import {
  HEADER_LENGTH,
  MAX_PACKET_LENGTH,
  PacketStatus,
  PacketType,
  readHeader,
  UNSUPPORTED_STATUS,
  writeHeader,
} from '../../../src/protocol/packet.ts';

describe('packet constants', () => {
  it('match docs/protocol/01 §2.1-2.2', () => {
    expect(PacketType).toEqual({ LOGIN: 0x02, RESPONSE: 0x04, ATTN: 0x06, NORMAL: 0x0f });
    expect(PacketStatus).toEqual({
      EOM: 0x01,
      ATTNACK: 0x02,
      ATTN: 0x04,
      EVENT: 0x08,
      SEAL: 0x10,
      ENCRYPT: 0x20,
      SYMENCRYPT: 0x40,
    });
    expect(UNSUPPORTED_STATUS).toBe(0x70);
    expect([HEADER_LENGTH, MAX_PACKET_LENGTH]).toEqual([8, 0xffff]);
  });
});

describe('writeHeader / readHeader', () => {
  it('write a big-endian length and zero channel, packet number and window', () => {
    const buf = Buffer.alloc(12, 0xee);
    writeHeader(buf, 2, { type: 0x0f, status: 0x01, length: 0x0102 });
    expect(buf.toString('hex')).toBe('eeee0f01010200000000eeee');
    expect(readHeader(buf, 2)).toEqual({ type: 0x0f, status: 0x01, length: 0x0102 });
  });

  it('round-trip the extremes', () => {
    const buf = Buffer.alloc(8);
    for (const header of [
      { type: 0, status: 0, length: 8 },
      { type: 0xff, status: 0xff, length: 0xffff },
    ]) {
      writeHeader(buf, 0, header);
      expect(readHeader(buf)).toEqual(header);
    }
  });

  it('readHeader ignores the channel, packet number and window', () => {
    expect(readHeader(Buffer.from('0401000a01020304', 'hex'))).toEqual({
      type: 0x04,
      status: 0x01,
      length: 10,
    });
  });

  it('reject values that do not fit, and offsets without room', () => {
    const buf = Buffer.alloc(8);
    const ok = { type: 0x0f, status: 0x01, length: 8 };
    expect(() => writeHeader(buf, 0, { ...ok, type: 0x100 })).toThrow(RangeError);
    expect(() => writeHeader(buf, 0, { ...ok, status: -1 })).toThrow(RangeError);
    expect(() => writeHeader(buf, 0, { ...ok, length: 7 })).toThrow(RangeError);
    expect(() => writeHeader(buf, 0, { ...ok, length: 0x10000 })).toThrow(RangeError);
    expect(() => writeHeader(buf, 1, ok)).toThrow(RangeError);
    expect(() => readHeader(buf, 1)).toThrow(RangeError);
    expect(() => readHeader(Buffer.alloc(7))).toThrow(RangeError);
  });
});
