// Loads the golden wire captures in test/fixtures/captures/ (format in that
// directory's README): packets, the messages they make up, and the session
// byte order the client chose at login.

import { readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CAPTURES_DIR: string = fileURLToPath(
  new URL('../fixtures/captures/', import.meta.url),
);

export type Direction = 'c2s' | 's2c';

/** Byte order of integers inside messages. The packet header is always big-endian. */
export type ByteOrder = 'le' | 'be';

/** Packet types the helpers need to recognise (docs/protocol/01 §2.1). */
export const PACKET_LOGIN = 0x02;
export const PACKET_ATTN = 0x06;

/** End-of-message status bit (docs/protocol/01 §2.2). */
export const STATUS_EOM = 0x01;

export interface CapturePacket {
  dir: Direction;
  /** Packet number within its direction, as recorded. */
  seq: number;
  /** Milliseconds since the connection opened. */
  t: number;
  type: number;
  status: number;
  /** The header's length field: the whole packet including the header. */
  length: number;
  /** The whole packet, header included. */
  bytes: Buffer;
  /** The bytes after the 8-byte header. */
  payload: Buffer;
}

export interface CaptureMessage {
  dir: Direction;
  /**
   * Type of the first packet. Later packets can have a different type: ASE
   * switched from 0x04 to 0x0F mid-message during login (docs/protocol/01 §2.1).
   */
  type: number;
  packets: CapturePacket[];
  /** The packets' payloads concatenated. */
  payload: Buffer;
  /** The last packet had EOM. False only for a message cut off by the end of the capture. */
  eom: boolean;
}

export interface Capture {
  file: string;
  conn: number;
  /** From the login record: payload byte 124 (`lint2`) is 3 for little-endian, 2 for big. */
  byteOrder: ByteOrder;
  /** Both directions, in capture order. */
  packets: CapturePacket[];
  messages: Record<Direction, CaptureMessage[]>;
}

interface CaptureRecord {
  conn: number;
  dir: Direction;
  seq: number;
  t: number;
  raw?: boolean;
  hex: string;
}

/**
 * Loads one capture. `name` is a path relative to `test/fixtures/captures/`
 * (`'jconnect/select1'`, with or without `.jsonl`) or an absolute path.
 *
 * Messages are packet payloads concatenated up to EOM, whatever the packet
 * types. An attention packet is a message on its own. A file can hold
 * several connections; pick one with `conn` (the default is the only one).
 */
export function loadCapture(name: string, conn?: number): Capture {
  const withExt = name.endsWith('.jsonl') ? name : `${name}.jsonl`;
  const file = isAbsolute(withExt) ? withExt : join(CAPTURES_DIR, withExt);
  const records: CaptureRecord[] = readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as CaptureRecord);

  const conns = [...new Set(records.map((r) => r.conn))];
  const chosen = conn ?? conns[0];
  if (chosen === undefined) throw new Error(`${file}: no packets`);
  if (conn === undefined && conns.length > 1) {
    throw new Error(`${file}: holds connections ${conns.join(', ')}; pass one`);
  }
  if (!conns.includes(chosen)) {
    throw new Error(`${file}: no connection ${chosen} (has ${conns.join(', ')})`);
  }

  const packets = records.filter((r) => r.conn === chosen).map((r) => toPacket(file, r));
  const messages = { c2s: toMessages(packets, 'c2s'), s2c: toMessages(packets, 's2c') };
  return { file, conn: chosen, byteOrder: loginByteOrder(file, messages.c2s), packets, messages };
}

/**
 * Every capture file under `test/fixtures/captures/`, as paths relative to
 * it with `/` separators on every OS (`'isql/select1.jsonl'`).
 */
export function listCaptures(): string[] {
  return readdirSync(CAPTURES_DIR, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.jsonl'))
    .map((path) => path.split(sep).join('/'))
    .sort();
}

function toPacket(file: string, r: CaptureRecord): CapturePacket {
  if (r.raw) throw new Error(`${file}: packet ${r.dir} #${r.seq} is a raw (non-TDS) chunk`);
  const bytes = Buffer.from(r.hex, 'hex');
  if (bytes.length < 8)
    throw new Error(`${file}: packet ${r.dir} #${r.seq} is shorter than a header`);
  return {
    dir: r.dir,
    seq: r.seq,
    t: r.t,
    type: bytes.readUInt8(0),
    status: bytes.readUInt8(1),
    length: bytes.readUInt16BE(2),
    bytes,
    payload: bytes.subarray(8),
  };
}

function toMessages(packets: CapturePacket[], dir: Direction): CaptureMessage[] {
  const messages: CaptureMessage[] = [];
  let pending: CapturePacket[] = [];
  const finish = (parts: CapturePacket[], eom: boolean): void => {
    const first = parts[0];
    if (first === undefined) return;
    const payload = Buffer.concat(parts.map((p) => p.payload));
    messages.push({ dir, type: first.type, packets: parts, payload, eom });
  };
  for (const packet of packets) {
    if (packet.dir !== dir) continue;
    if (packet.type === PACKET_ATTN) {
      finish([packet], (packet.status & STATUS_EOM) !== 0);
      continue;
    }
    pending.push(packet);
    if (packet.status & STATUS_EOM) {
      finish(pending, true);
      pending = [];
    }
  }
  finish(pending, false);
  return messages;
}

const LINT2_OFFSET = 124;

function loginByteOrder(file: string, c2s: CaptureMessage[]): ByteOrder {
  const login = c2s.find((m) => m.type === PACKET_LOGIN);
  if (login === undefined) throw new Error(`${file}: no login record, so no byte order`);
  const lint2 = login.payload[LINT2_OFFSET];
  if (lint2 === 3) return 'le';
  if (lint2 === 2) return 'be';
  throw new Error(`${file}: login lint2 is ${lint2}, expected 2 (big-endian) or 3 (little)`);
}
