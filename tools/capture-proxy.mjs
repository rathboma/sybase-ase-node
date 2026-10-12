#!/usr/bin/env node
// TDS capture proxy: sits between a client (isql, jConnect, jTDS, our driver)
// and an ASE server, forwarding bytes untouched and recording every TDS packet.
//
//   node tools/capture-proxy.mjs --listen 5001 --target 127.0.0.1:5000 --out captures/foo.jsonl
//
// Output is JSON Lines, one record per TDS packet:
//   {"conn":1,"dir":"c2s","seq":0,"t":12,"type":2,"status":0,"len":512,"hex":"0200..."}
// "t" is milliseconds since the connection opened. If a stream stops looking
// like TDS (e.g. TLS), the remaining bytes are recorded as {"raw":true} chunks.
// A one-line summary per packet is printed to stdout.

import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]);
    return acc;
  }, []),
);

const listenPort = Number(args.listen ?? 5001);
const [targetHost, targetPortStr] = (args.target ?? '127.0.0.1:5000').split(':');
const targetPort = Number(targetPortStr ?? 5000);
const outPath = args.out ?? `captures/capture-${Date.now()}.jsonl`;

fs.mkdirSync(path.dirname(outPath), { recursive: true });
const out = fs.createWriteStream(outPath, { flags: 'a' });

const PACKET_TYPES = {
  0x01: 'LANG(4.x)', 0x02: 'LOGIN', 0x03: 'RPC(4.x)', 0x04: 'RESPONSE',
  0x06: 'ATTN', 0x07: 'BULK', 0x0f: 'NORMAL', 0x11: 'CMDSEQ', 0x12: 'PRELOGIN',
};

let connCounter = 0;

function makeSplitter(conn, dir, started) {
  let buf = Buffer.alloc(0);
  let seq = 0;
  let raw = false;
  return (chunk) => {
    const t = Date.now() - started;
    if (raw) {
      out.write(JSON.stringify({ conn, dir, seq: seq++, t, raw: true, hex: chunk.toString('hex') }) + '\n');
      return;
    }
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 8) {
      const type = buf[0];
      const len = buf.readUInt16BE(2);
      if (len < 8 || !(type in PACKET_TYPES)) {
        // Not TDS framing (TLS handshake, garbage): dump the rest raw.
        raw = true;
        out.write(JSON.stringify({ conn, dir, seq: seq++, t, raw: true, hex: buf.toString('hex') }) + '\n');
        buf = Buffer.alloc(0);
        return;
      }
      if (buf.length < len) return;
      const pkt = buf.subarray(0, len);
      buf = buf.subarray(len);
      const status = pkt[1];
      out.write(
        JSON.stringify({ conn, dir, seq: seq++, t, type, status, len, hex: pkt.toString('hex') }) + '\n',
      );
      const firstToken = len > 8 ? '0x' + pkt[8].toString(16).padStart(2, '0') : '-';
      console.log(
        `#${conn} ${dir === 'c2s' ? '-->' : '<--'} ${PACKET_TYPES[type].padEnd(9)} ` +
          `status=0x${status.toString(16).padStart(2, '0')} len=${String(len).padStart(5)} first=${firstToken}`,
      );
    }
  };
}

const server = net.createServer((client) => {
  const conn = ++connCounter;
  const started = Date.now();
  const upstream = net.connect(targetPort, targetHost);
  const c2s = makeSplitter(conn, 'c2s', started);
  const s2c = makeSplitter(conn, 's2c', started);
  console.log(`#${conn} open from ${client.remoteAddress}:${client.remotePort}`);

  client.on('data', (d) => { c2s(d); upstream.write(d); });
  upstream.on('data', (d) => { s2c(d); client.write(d); });
  const close = (who) => () => {
    console.log(`#${conn} closed by ${who}`);
    client.destroy();
    upstream.destroy();
  };
  client.on('close', close('client'));
  upstream.on('close', close('server'));
  client.on('error', () => {});
  upstream.on('error', (e) => console.error(`#${conn} upstream error: ${e.message}`));
});

server.listen(listenPort, '0.0.0.0', () => {
  console.log(`capture proxy :${listenPort} -> ${targetHost}:${targetPort}, writing ${outPath}`);
});
