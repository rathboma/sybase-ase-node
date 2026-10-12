#!/usr/bin/env node
// Human-readable dump of a capture-proxy JSONL file: packets are reassembled
// into messages (up to EOM), and each message gets a token outline plus an
// optional hex dump.
//
//   node tools/capture-dump.mjs <capture.jsonl> [--conn N] [--dir c2s|s2c]
//        [--grep TEXT] [--hex] [--max BYTES] [--be|--le]
//
//   --grep TEXT  start at the first message whose bytes contain TEXT (UTF-8 or latin1),
//                e.g. the SQL you care about, to skip login/driver chatter
//   --hex        hex+ASCII dump of each message (first --max bytes, default 512)
//
// The token outline is a heuristic walker, NOT the driver's parser. It uses
// the token-class length rules (docs/protocol/03 §1.2) and decodes a few headers (SQL
// text, RPC names, EED messages, ENVCHANGE, DONE, LOGINACK). It stops at
// tokens whose size depends on a previous format token (ROW, PARAMS...),
// because it doesn't decode formats. Session byte order is taken from the
// login record (payload byte 124, lint2: 2 = big-endian as jConnect sends,
// 3 = little-endian) unless --be/--le is given. For a full independent decode
// use tools/capture-to-pcap.mjs + tshark.

import fs from 'node:fs';

const argv = process.argv.slice(2);
const file = argv.find((a) => !a.startsWith('--') && !/^\d+$/.test(a) && !['c2s', 's2c'].includes(a));
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const flag = (name) => argv.includes(`--${name}`);
if (!file) {
  console.error('usage: capture-dump.mjs <capture.jsonl> [--conn N] [--dir c2s|s2c] [--grep TEXT] [--hex] [--max BYTES] [--be|--le]');
  process.exit(1);
}
const onlyConn = opt('conn') !== undefined ? Number(opt('conn')) : undefined;
const onlyDir = opt('dir');
const grep = opt('grep');
const maxHex = Number(opt('max') ?? 512);

const PACKET_TYPES = {
  0x01: 'LANG(4.x)', 0x02: 'LOGIN', 0x03: 'RPC(4.x)', 0x04: 'RESPONSE',
  0x06: 'ATTN', 0x07: 'BULK', 0x0f: 'NORMAL', 0x11: 'CMDSEQ',
};

const TOKEN_NAMES = {
  0x10: 'CURDECLARE3', 0x20: 'PARAMFMT2', 0x21: 'LANGUAGE', 0x22: 'ORDERBY2', 0x23: 'CURDECLARE2',
  0x2a: 'COLFMTOLD', 0x60: 'DEBUGCMD', 0x61: 'ROWFMT2', 0x62: 'DYNAMIC2', 0x63: 'OPTIONCMD2',
  0x65: 'MSG', 0x71: 'LOGOUT', 0x78: 'OFFSET', 0x79: 'RETURNSTATUS', 0x7c: 'PROCID',
  0x80: 'CURCLOSE', 0x81: 'CURDELETE', 0x82: 'CURFETCH', 0x83: 'CURINFO', 0x84: 'CUROPEN',
  0x85: 'CURUPDATE', 0x86: 'CURDECLARE', 0x87: 'CURINFO2', 0x88: 'CURINFO3', 0xa0: 'COLNAME',
  0xa1: 'COLFMT', 0xa2: 'EVENTNOTICE', 0xa4: 'TABNAME', 0xa5: 'COLINFO', 0xa6: 'OPTIONCMD',
  0xa7: 'ALTNAME', 0xa8: 'ALTFMT', 0xa9: 'ORDERBY', 0xaa: 'ERROR', 0xab: 'INFO',
  0xac: 'RETURNVALUE', 0xad: 'LOGINACK', 0xae: 'CONTROL', 0xaf: 'ALTCONTROL', 0xca: 'KEY',
  0xd1: 'ROW', 0xd3: 'ALTROW', 0xd7: 'PARAMS', 0xe0: 'RPC', 0xe2: 'CAPABILITY',
  0xe3: 'ENVCHANGE', 0xe5: 'EED', 0xe6: 'DBRPC', 0xe7: 'DYNAMIC', 0xe8: 'DBRPC2',
  0xec: 'PARAMFMT', 0xee: 'ROWFMT', 0xfd: 'DONE', 0xfe: 'DONEPROC', 0xff: 'DONEINPROC',
};

// Length kind from the token-class bits (docs/protocol/03-commands-and-tokens.md §1.2):
// a number = fixed body size; 'u8'/'u16'/'u32' = length prefix of that width;
// 'data' = no length, described by the previous format token; null = undefined.
function lengthKind(code) {
  if (code === 0x10) return 'u32'; // CURDECLARE3 exception
  if ((code & 0xe0) === 0xc0) return 'data';
  if ((code & 0x30) === 0x30) return [1, 2, 4, 8][(code >> 2) & 3];
  const hi = code & 0xf0;
  if (hi === 0x80 || hi === 0xa0 || hi === 0xe0) return 'u16';
  if ((code & 0xfc) === 0x20 || (code & 0xfc) === 0x60) return 'u32';
  if ([0x24, 0x28, 0x64, 0x68].includes(code & 0xfc)) return 'u8';
  return null;
}

const DONE_BITS = [
  [0x1, 'MORE'], [0x2, 'ERROR'], [0x4, 'INXACT'], [0x8, 'PROC'], [0x10, 'COUNT'],
  [0x20, 'ATTN'], [0x40, 'EVENT'], [0x100, 'SERVERERROR'],
];
const ENVCHANGE_TYPES = { 1: 'DATABASE', 2: 'LANGUAGE', 3: 'CHARSET', 4: 'PACKETSIZE' };

const records = fs
  .readFileSync(file, 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));

// Reassemble messages per connection and direction.
const messages = [];
const pending = new Map();
for (const r of records) {
  if (r.raw) {
    messages.push({ conn: r.conn, dir: r.dir, raw: true, payload: Buffer.from(r.hex, 'hex'), packets: 1 });
    continue;
  }
  const key = `${r.conn}:${r.dir}`;
  const pkt = Buffer.from(r.hex, 'hex');
  const m = pending.get(key) ?? { conn: r.conn, dir: r.dir, type: r.type, parts: [], packets: 0, t: r.t };
  m.parts.push(pkt.subarray(8));
  m.packets++;
  pending.set(key, m);
  // Attention packets carry no payload and are their own message.
  if (r.status & 0x01 || r.type === 0x06) {
    m.payload = Buffer.concat(m.parts);
    messages.push(m);
    pending.delete(key);
  }
}
for (const m of pending.values()) {
  m.payload = Buffer.concat(m.parts);
  m.incomplete = true;
  messages.push(m);
}

// Byte order per connection from the login record.
const bigEndian = new Map();
for (const m of messages) {
  if (m.dir === 'c2s' && m.type === 0x02 && !bigEndian.has(m.conn)) {
    bigEndian.set(m.conn, flag('be') ? true : flag('le') ? false : m.payload[124] === 2);
  }
}

function hexdump(buf, max) {
  const lines = [];
  const n = Math.min(buf.length, max);
  for (let i = 0; i < n; i += 16) {
    const chunk = buf.subarray(i, Math.min(i + 16, n));
    const hex = [...chunk].map((b) => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = [...chunk].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
    lines.push(`      ${i.toString(16).padStart(4, '0')}  ${hex.padEnd(47)}  ${ascii}`);
  }
  if (buf.length > max) lines.push(`      ... ${buf.length - max} more bytes`);
  return lines.join('\n');
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

function outline(buf, be) {
  const out = [];
  let p = 0;
  const u16 = (o) => (be ? buf.readUInt16BE(o) : buf.readUInt16LE(o));
  const u32 = (o) => (be ? buf.readUInt32BE(o) : buf.readUInt32LE(o));
  const str = (o, n) => {
    const bytes = buf.subarray(o, o + n);
    try {
      return utf8.decode(bytes); // valid UTF-8 (utf8 sessions)
    } catch {
      return bytes.toString('latin1'); // single-byte charsets (iso_1 sessions)
    }
  };
  try {
    while (p < buf.length) {
      const code = buf[p];
      const kind = lengthKind(code);
      const name = TOKEN_NAMES[code] ?? `TOKEN_0x${code.toString(16)}`;
      if (kind === null) {
        out.push(`?? 0x${code.toString(16)} at offset ${p} is not a valid token (protocol error); stopping`);
        break;
      }
      if (kind === 'data') {
        out.push(`${name} ... (size depends on the preceding format token; outline stops here, ${buf.length - p} bytes left)`);
        break;
      }
      let bodyStart = p + 1;
      let len;
      if (typeof kind === 'number') len = kind;
      else if (kind === 'u8') { len = buf[p + 1]; bodyStart += 1; }
      else if (kind === 'u16') { len = u16(p + 1); bodyStart += 2; }
      else { len = u32(p + 1); bodyStart += 4; }
      const b = bodyStart;
      let detail = '';
      switch (code) {
        case 0x21: detail = `status=0x${buf[b].toString(16)} "${str(b + 1, Math.min(len - 1, 300))}"`; break;
        case 0xe6: { const nl = buf[b]; detail = `"${str(b + 1, nl)}" options=0x${u16(b + 1 + nl).toString(16)}`; break; }
        case 0xe7: {
          const type = buf[b], status = buf[b + 1], idl = buf[b + 2];
          const id = str(b + 3, idl);
          let stmt = '';
          if (len > 3 + idl) { const sl = u16(b + 3 + idl); stmt = ` "${str(b + 5 + idl, Math.min(sl, 300))}"`; }
          detail = `type=0x${type.toString(16)} status=0x${status.toString(16)} id="${id}"${stmt}`;
          break;
        }
        case 0xe5: {
          let o = b;
          const num = u32(o); o += 4;
          const state = buf[o++], cls = buf[o++];
          const sl = buf[o++]; const sqlstate = str(o, sl); o += sl;
          const status = buf[o++]; const tran = u16(o); o += 2;
          const ml = u16(o); o += 2; const msg = str(o, ml).trim();
          detail = `msg=${num} severity=${cls} state=${state} sqlstate=${sqlstate} status=0x${status.toString(16)} tran=${tran} "${msg}"`;
          break;
        }
        case 0xe3: {
          let o = b; const parts = [];
          while (o < b + len) {
            const type = buf[o++]; const nl = buf[o++]; const nv = str(o, nl); o += nl;
            const ol = buf[o++]; const ov = str(o, ol); o += ol;
            parts.push(`${ENVCHANGE_TYPES[type] ?? type}: "${ov}" -> "${nv}"`);
          }
          detail = parts.join(', ');
          break;
        }
        case 0xfd: case 0xfe: case 0xff: {
          const st = u16(b);
          const bits = DONE_BITS.filter(([m]) => st & m).map(([, n]) => n).join('|') || 'FINAL';
          detail = `status=0x${st.toString(16)}(${bits}) tran=${u16(b + 2)} count=${u32(b + 4)}`;
          break;
        }
        case 0x79: detail = `${be ? buf.readInt32BE(b) : buf.readInt32LE(b)}`; break;
        case 0xad: {
          const nl = buf[b + 5];
          detail = `status=${buf[b]} tds=${[...buf.subarray(b + 1, b + 5)].join('.')} prog="${str(b + 6, nl)}" ver=${[...buf.subarray(b + 6 + nl, b + 10 + nl)].join('.')}`;
          break;
        }
        case 0x65: detail = `status=0x${buf[b].toString(16)} msgid=${u16(b + 1)}`; break;
        case 0x71: detail = `options=0x${buf[b].toString(16)}`; break;
      }
      out.push(`${name} (${len} B)${detail ? ' ' + detail : ''}`);
      p = bodyStart + len;
    }
  } catch (e) {
    out.push(`!! outline failed at offset ${p}: ${e.message}`);
  }
  return out;
}

let started = !grep;
// Match the text as UTF-8 or as a single-byte charset, whichever the client sent.
const grepNeedles = grep ? [Buffer.from(grep, 'utf8'), Buffer.from(grep, 'latin1')] : [];
const idx = new Map();
for (const m of messages) {
  const key = `${m.conn}:${m.dir}`;
  const n = idx.get(key) ?? 0;
  idx.set(key, n + 1);
  if (onlyConn !== undefined && m.conn !== onlyConn) continue;
  if (!started && grepNeedles.some((n) => m.payload.includes(n))) started = true;
  if (!started) continue;
  if (onlyDir && m.dir !== onlyDir) continue;
  const arrow = m.dir === 'c2s' ? '-->' : '<--';
  const ptype = m.raw ? 'RAW' : PACKET_TYPES[m.type] ?? `0x${m.type.toString(16)}`;
  console.log(
    `#${m.conn} ${arrow} ${ptype.padEnd(9)} msg ${n}  ${m.payload.length} B in ${m.packets} pkt(s)` +
      `${m.t !== undefined ? `  t=${m.t}ms` : ''}${m.incomplete ? '  (NO EOM)' : ''}`,
  );
  if (m.raw) {
    console.log(hexdump(m.payload, maxHex));
    continue;
  }
  if (m.type === 0x02) {
    console.log(`      login record (${bigEndian.get(m.conn) ? 'big' : 'little'}-endian session); see docs/protocol/01-packets-and-login.md`);
    // The capability token follows the fixed login record.
    const cap = m.payload.indexOf(0xe2, 500);
    if (cap > 0) console.log(`      CAPABILITY token at offset ${cap}`);
  } else if (m.type !== 0x06) {
    for (const line of outline(m.payload, bigEndian.get(m.conn) ?? false)) console.log(`      ${line}`);
  }
  if (flag('hex')) console.log(hexdump(m.payload, maxHex));
}
