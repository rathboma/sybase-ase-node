// Sanity checks over every wire capture, so a truncated or hand-edited
// fixture fails here rather than as a confusing parser test failure.

import { describe, expect, it } from 'vitest';
import { type ByteOrder, listCaptures, loadCapture, STATUS_EOM } from '../helpers/captures.ts';

// Session byte order per capture directory (test/fixtures/captures/README.md).
const BYTE_ORDER: Record<string, ByteOrder> = {
  isql: 'le',
  jtds: 'le',
  jconnect: 'be',
  ase157: 'be',
  'node-spike': 'le',
  driver: 'le',
};

const files = listCaptures();

it('finds captures from every client', () => {
  const dirs = new Set(files.map((file) => file.split(/[\\/]/)[0]));
  expect([...dirs].sort()).toEqual(Object.keys(BYTE_ORDER).sort());
});

describe.each(files)('%s', (file) => {
  const capture = loadCapture(file);

  it('has packets whose header length is their byte length', () => {
    for (const packet of capture.packets) {
      const where = `${packet.dir} packet #${packet.seq}`;
      expect(packet.length, where).toBe(packet.bytes.length);
      // Channel, packet number and window are always 0 (docs/protocol/01 §2).
      expect(packet.bytes.subarray(4, 8).toString('hex'), where).toBe('00000000');
    }
  });

  it('has only complete messages, each ending with EOM', () => {
    for (const message of [...capture.messages.c2s, ...capture.messages.s2c]) {
      const last = message.packets.at(-1);
      const where = `${message.dir} message from packet #${message.packets[0]?.seq}`;
      expect(message.eom, where).toBe(true);
      expect((last?.status ?? 0) & STATUS_EOM, where).toBe(STATUS_EOM);
      for (const packet of message.packets.slice(0, -1)) {
        expect(packet.status & STATUS_EOM, where).toBe(0);
      }
    }
    expect(capture.messages.c2s.length).toBeGreaterThan(0);
    expect(capture.messages.s2c.length).toBeGreaterThan(0);
  });

  it('uses the byte order its client is known for', () => {
    const client = file.split(/[\\/]/)[0] ?? '';
    expect(capture.byteOrder).toBe(BYTE_ORDER[client]);
  });
});
