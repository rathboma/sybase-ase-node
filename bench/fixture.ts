// The million-row response the parser and replay benchmarks decode, built
// from a real one: bench/fixtures/rows-1000.jsonl holds our driver's
// session running FIXTURE_QUERY against ASE 16.0. Its response's ROW tokens
// are repeated to make TABLE_ROWS rows, after the same ROWFMT2 and before
// the same DONE (its count patched), and cut into packets of the size the
// server chose, as ASE sends them.

import { ByteReader } from '../src/protocol/bytes/byte-reader.ts';
import { ByteWriter } from '../src/protocol/bytes/byte-writer.ts';
import { PacketType } from '../src/protocol/packet.ts';
import { PacketWriter } from '../src/protocol/packet-writer.ts';
import { TOKEN_DECODERS } from '../src/protocol/tokens/decoders.ts';
import { TokenCode, tokenLength } from '../src/protocol/tokens/index.ts';
import { createParseContext } from '../src/protocol/tokens/token-stream-parser.ts';
import { DataType } from '../src/types/datatypes.ts';
import { loadCapture } from '../test/helpers/captures.ts';
import { FIXTURE, FIXTURE_QUERY, TABLE_ROWS } from './config.ts';

export interface BenchFixture {
  /** The server's packets for the whole session, by message, the query's response replaced. */
  readonly responses: readonly Buffer[][];
  /** What the recorded client sent first in each message: its first token byte. */
  readonly requests: readonly number[];
  /** Which response is the query's. */
  readonly queryIndex: number;
  /** The query's million-row response as one byte stream (packets with headers). */
  readonly stream: Buffer;
  readonly rows: number;
  readonly packetSize: number;
}

/** Where each token of a message starts and ends, and its code. */
interface TokenSpan {
  readonly code: number;
  readonly start: number;
  readonly end: number;
}

/** Splits a response into tokens, decoding those with no length to find their end. */
function tokenSpans(payload: Buffer): TokenSpan[] {
  const reader = new ByteReader('le');
  reader.push(payload);
  const ctx = createParseContext('le');
  const spans: TokenSpan[] = [];
  while (reader.available() > 0) {
    const start = payload.length - reader.available();
    const code = reader.u8();
    const length = tokenLength(code);
    if (length === undefined) throw new Error(`0x${code.toString(16)} at ${start} is no token`);
    if (length.kind === 'none') {
      const decode = TOKEN_DECODERS.get(code);
      if (decode === undefined) throw new Error(`no decoder for token 0x${code.toString(16)}`);
      decode(reader, ctx);
    } else {
      let size: number = length.size;
      if (length.kind === 'prefix')
        size = size === 1 ? reader.u8() : size === 2 ? reader.u16() : reader.u32();
      const body = new ByteReader('le');
      body.push(reader.bytes(size));
      // Format tokens set the row format the ROWs after them need.
      TOKEN_DECODERS.get(code)?.(body, ctx);
    }
    spans.push({ code, start, end: payload.length - reader.available() });
  }
  return spans;
}

export function loadBenchFixture(rows: number = TABLE_ROWS): BenchFixture {
  const capture = loadCapture(FIXTURE);
  if (capture.byteOrder !== 'le') throw new Error(`${FIXTURE}: expected a little-endian session`);
  const { c2s, s2c } = capture.messages;
  const queryIndex = c2s.findIndex((m) => m.payload.includes(Buffer.from(FIXTURE_QUERY)));
  const response = s2c[queryIndex];
  if (response === undefined) throw new Error(`${FIXTURE}: no response to ${FIXTURE_QUERY}`);
  const packetSize = Math.max(...response.packets.map((p) => p.length));

  const spans = tokenSpans(response.payload);
  const rowSpans = spans.filter((s) => s.code === TokenCode.ROW);
  const first = rowSpans[0];
  const last = rowSpans.at(-1);
  if (first === undefined || last === undefined) throw new Error(`${FIXTURE}: no rows`);
  const prelude = response.payload.subarray(0, first.start);
  const sample = response.payload.subarray(first.start, last.end);
  const tail = Buffer.from(response.payload.subarray(last.end));
  if (rows % rowSpans.length !== 0) {
    throw new Error(`rows must be a multiple of the fixture's ${rowSpans.length}`);
  }
  // The final DONE's count: u8 token, u16 status, u16 tranState, i32 count.
  const done = spans.at(-1);
  if (done?.code !== TokenCode.DONE)
    throw new Error(`${FIXTURE}: the response doesn't end in a DONE`);
  tail.writeInt32LE(rows, done.start - last.end + 5);

  const payload = Buffer.concat([
    prelude,
    ...Array.from({ length: rows / rowSpans.length }, () => sample),
    tail,
  ]);
  const packets = new PacketWriter(packetSize).encode(PacketType.RESPONSE, payload);
  const responses = s2c.map((m, i) => (i === queryIndex ? packets : m.packets.map((p) => p.bytes)));
  const requests = c2s.map((m) => m.payload[0] ?? -1);
  return { responses, requests, queryIndex, stream: Buffer.concat(packets), rows, packetSize };
}

/** Each LOB of the multi-LOB case: as big as the issue's slowest case (#90). */
export const LOB_SIZE: number = 4 * 2 ** 20;

/**
 * The response to `select id, a, b, c, d` with one row of two 4 MiB text
 * and two 4 MiB image values (#90), in 2048-byte packets: a row the parser
 * reads over some 8000 packets.
 */
export function multiLobStream(packetSize = 2048): Buffer {
  const w = new ByteWriter('le');
  const columns: [string, number][] = [
    ['id', DataType.INT4],
    ['a', DataType.TEXT],
    ['b', DataType.TEXT],
    ['c', DataType.IMAGE],
    ['d', DataType.IMAGE],
  ];
  const fmt = new ByteWriter('le').u16(columns.length);
  for (const [name, dataType] of columns) {
    fmt.u8(name.length).bytes(Buffer.from(name)).u8(0x10).i32(0).u8(dataType);
    if (dataType !== DataType.INT4) fmt.u32(0x7fff_ffff).u16(2).bytes(Buffer.from('#t'));
    fmt.u8(0);
  }
  const body = fmt.toBuffer();
  w.u8(TokenCode.ROWFMT).u16(body.length).bytes(body);
  w.u8(TokenCode.ROW).i32(1);
  for (const fill of [0x61, 0x62, 0x63, 0x64]) {
    w.u8(16).bytes(Buffer.alloc(24, 0x11)).u32(LOB_SIZE).bytes(Buffer.alloc(LOB_SIZE, fill));
  }
  w.u8(TokenCode.DONE).u16(0x10).u16(0).i32(1);
  return Buffer.concat(new PacketWriter(packetSize).encode(PacketType.RESPONSE, w.toBuffer()));
}
