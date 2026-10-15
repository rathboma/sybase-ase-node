// The spike's hex-dump captures in spike/captures/ (docs/protocol/01
// Appendix A): the golden login our encoders must reproduce, and the
// inputs that produced it.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Capabilities } from '../../src/protocol/capabilities.ts';
import type { LoginRecordOptions } from '../../src/protocol/login/login-record.ts';
import type { Direction } from './captures.ts';

export const SPIKE_CAPTURES_DIR: string = fileURLToPath(
  new URL('../../spike/captures/', import.meta.url),
);

export interface SpikePacket {
  dir: Direction;
  /** The number after `#`, counted across both directions. */
  seq: number;
  /** The whole packet, header included. */
  bytes: Buffer;
}

/**
 * The packets of a spike capture (`login-select1`, with or without `.txt`).
 * Each starts at a `>>> C->S #n` or `<<< S->C #n` line, followed by lines
 * of offset, up to 16 hex bytes and their ASCII.
 */
export function loadSpikeCapture(name: string): SpikePacket[] {
  const file = `${SPIKE_CAPTURES_DIR}${name.endsWith('.txt') ? name : `${name}.txt`}`;
  const packets: SpikePacket[] = [];
  let hex: string[] = [];
  const flush = (): void => {
    const last = packets.at(-1);
    if (last !== undefined) last.bytes = Buffer.from(hex.join(''), 'hex');
    hex = [];
  };
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const start = /^(>>> C->S|<<< S->C) #(\d+) /.exec(line);
    if (start !== null) {
      flush();
      const dir = start[1]?.startsWith('>>>') ? 'c2s' : 's2c';
      packets.push({ dir, seq: Number(start[2]), bytes: Buffer.alloc(0) });
      continue;
    }
    // "  0000  02 00 02 00 ...  ascii": 16 bytes take 47 characters.
    if (/^ {2}[0-9a-f]{4} {2}[0-9a-f]{2}/.test(line)) {
      const bytes = line.slice(8, 8 + 47).trim();
      hex.push(...bytes.split(/ +/));
    }
  }
  flush();
  for (const packet of packets) {
    if (packet.bytes.length !== packet.bytes.readUInt16BE(2)) {
      throw new Error(`${file}: packet #${packet.seq} doesn't match its header length`);
    }
  }
  return packets;
}

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** The capability bits the spike sends (01 §5.4): with SINT1 (82), without the later data-type bits. */
export const SPIKE_CAPABILITIES: Capabilities = {
  request: new Set([
    ...[1, 2, 4, 7, 8, 9, ...range(10, 32), 40, 49, 50, 51, 59, ...range(61, 64), 66, 71, 72],
    ...[79, 80, 82, 83, 86, 87, 93, 94],
  ]),
  response: new Set([33, 67]),
};

/** The login inputs behind `login-select1.txt` (its header and `spike/login-spike.mjs`). */
export const SPIKE_LOGIN: LoginRecordOptions = {
  user: 'sa',
  password: 'sybase',
  hostName: 'vm',
  hostProcess: '22522',
  appName: 'login-spike',
  serverName: 'DB_TEST',
  programName: 'node-spike',
  programVersion: [0, 1, 0, 0],
  language: 'us_english',
  charset: 'iso_1',
  packetSize: 2048,
};
