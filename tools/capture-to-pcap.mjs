#!/usr/bin/env node
// Converts a capture-proxy JSONL file into a pcap so Wireshark/tshark's TDS
// dissector can be used as an independent decoder:
//
//   node tools/capture-to-pcap.mjs captures/foo.jsonl /tmp/foo.pcap [--conn N]
//   tshark -r /tmp/foo.pcap -d tcp.port==5000,tds -O tds
//
// Each connection gets its own client port (40000 + conn); the server is
// 10.0.0.2:5000. TCP sequence numbers are tracked per direction so tshark
// reassembles PDUs; checksums are left at zero (tshark doesn't verify them).

import fs from 'node:fs';

const [input, output, ...rest] = process.argv.slice(2);
if (!input || !output) {
  console.error('usage: capture-to-pcap.mjs <in.jsonl> <out.pcap> [--conn N]');
  process.exit(1);
}
const onlyConn = rest[0] === '--conn' ? Number(rest[1]) : undefined;

const records = fs
  .readFileSync(input, 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l))
  .filter((r) => onlyConn === undefined || r.conn === onlyConn);

const CLIENT_IP = [10, 0, 0, 1];
const SERVER_IP = [10, 0, 0, 2];
const SERVER_PORT = 5000;

const chunks = [];
const global = Buffer.alloc(24);
global.writeUInt32LE(0xa1b2c3d4, 0);
global.writeUInt16LE(2, 4);
global.writeUInt16LE(4, 6);
global.writeUInt32LE(65535, 16);
global.writeUInt32LE(1, 20); // LINKTYPE_ETHERNET
chunks.push(global);

const seqs = new Map(); // `${conn}:${dir}` -> next seq

function frame(rec) {
  const payload = Buffer.from(rec.hex, 'hex');
  const c2s = rec.dir === 'c2s';
  const clientPort = 40000 + rec.conn;
  const key = `${rec.conn}:${rec.dir}`;
  const otherKey = `${rec.conn}:${c2s ? 's2c' : 'c2s'}`;
  const seq = seqs.get(key) ?? 1000;
  const ack = seqs.get(otherKey) ?? 1000;
  seqs.set(key, (seq + payload.length) >>> 0);

  const eth = Buffer.alloc(14);
  eth.writeUInt16BE(0x0800, 12);
  const ip = Buffer.alloc(20);
  ip[0] = 0x45;
  ip.writeUInt16BE(20 + 20 + payload.length, 2);
  ip[8] = 64;
  ip[9] = 6;
  Buffer.from(c2s ? CLIENT_IP : SERVER_IP).copy(ip, 12);
  Buffer.from(c2s ? SERVER_IP : CLIENT_IP).copy(ip, 16);
  const tcp = Buffer.alloc(20);
  tcp.writeUInt16BE(c2s ? clientPort : SERVER_PORT, 0);
  tcp.writeUInt16BE(c2s ? SERVER_PORT : clientPort, 2);
  tcp.writeUInt32BE(seq, 4);
  tcp.writeUInt32BE(ack, 8);
  tcp[12] = 5 << 4;
  tcp[13] = 0x18; // PSH|ACK
  tcp.writeUInt16BE(65535, 14);

  const body = Buffer.concat([eth, ip, tcp, payload]);
  const hdr = Buffer.alloc(16);
  const t = rec.t ?? 0;
  hdr.writeUInt32LE(Math.floor(t / 1000) + rec.conn * 100, 0);
  hdr.writeUInt32LE((t % 1000) * 1000, 4);
  hdr.writeUInt32LE(body.length, 8);
  hdr.writeUInt32LE(body.length, 12);
  chunks.push(hdr, body);
}

records.forEach(frame);
fs.writeFileSync(output, Buffer.concat(chunks));
console.log(`wrote ${records.length} packets to ${output}`);
