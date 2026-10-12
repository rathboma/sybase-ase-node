#!/usr/bin/env node
// login-spike.mjs -- THROWAWAY spike: TDS 5.0 login + one language query
// against SAP/Sybase ASE, using only Node built-ins.
//
// Purpose: prove the packet framing / login / capability / auth layer
// documented in docs/protocol/01-packets-and-login.md against a live
// server, and serve as a known-good byte reference for later agents.
// It is deliberately linear and verbose; it is NOT driver code.
//
// Usage:
//   node spike/login-spike.mjs [options]
//     --host H            (default localhost)
//     --port P            (default 5000)
//     --user U            (default sa)
//     --password PW       (default sybase)
//     --server-name S     lservname in login record (default DB_TEST)
//     --charset CS        lcharset (default iso_1)
//     --packet-size N     lpacketsize we ask for (default 2048)
//     --query SQL         (default: select 1 as one, 'abc' as s, getdate() as d)
//     --encrypt           encrypted-password login (RSA-OAEP, ENCRYPT3/ENCRYPT4)
//     --odce-cap          also request TDS_REQ_COMMAND_ENCRYPTION (cap bit 106);
//                         the server then answers with TDS_MSG_SEC_ENCRYPT4
//     --cancel            after the query, run a 'waitfor' and cancel it with
//                         an attention packet, then prove the session still works
//     --capture FILE      write a hex dump of every packet (both directions)
//     --hex               print every packet as hex to stdout as well
//     --login-one-packet  send login record + capability in ONE packet
//                         (experiment; real clients split at 512 bytes)
//
// All multi-byte token fields are LITTLE-endian because the login record
// below declares lint2=3/lint4=1 (LSB first). Packet headers are always
// big-endian.

import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------- options
const opts = {
  host: 'localhost', port: 5000, user: 'sa', password: 'sybase',
  'server-name': 'DB_TEST', charset: 'iso_1', 'packet-size': 2048,
  query: "select 1 as one, 'abc' as s, getdate() as d",
  encrypt: false, 'odce-cap': false, cancel: false, capture: null, hex: false,
  'login-one-packet': false,
};
function parseArgs(argv) {
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, '');
    if (!(k in opts)) { console.error(`unknown option --${k}`); process.exit(2); }
    if (typeof opts[k] === 'boolean') opts[k] = true;
    else opts[k] = typeof opts[k] === 'number' ? Number(argv[++i]) : argv[++i];
  }
}

// ---------------------------------------------------------------- constants
const BUF = { LANG: 0x01, LOGIN: 0x02, RPC: 0x03, RESPONSE: 0x04, ATTN: 0x06, BULK: 0x07, NORMAL: 0x0f };
const BUFNAME = { 1: 'LANG', 2: 'LOGIN', 3: 'RPC', 4: 'RESPONSE', 6: 'ATTN', 7: 'BULK', 15: 'NORMAL' };
const ST = { EOM: 0x01, ATTNACK: 0x02, ATTN: 0x04, EVENT: 0x08 };
const HDR = 8;
const TDS_MSG_SEC_ENCRYPT3 = 30, TDS_MSG_SEC_LOGPWD3 = 31, TDS_MSG_SEC_REMPWD3 = 32;
const TDS_MSG_SEC_SYMKEY = 34, TDS_MSG_SEC_ENCRYPT4 = 35;
const LOG_STATUS = { 5: 'TDS_LOG_SUCCEED', 6: 'TDS_LOG_FAIL', 7: 'TDS_LOG_NEGOTIATE' };
const ENV_TYPE = { 1: 'DB', 2: 'LANG', 3: 'CHARSET', 4: 'PACKSIZE' };

// Capability bit numbers (see doc section 4). Bit N lives in byte
// (len-1 - floor(N/8)), bit (N % 8) -- i.e. the mask is big-endian.
const REQ_CAPS = [
  1, 2, 4, 7, 8, 9,              // LANG RPC MSTMT DYNF MSG PARAM
  ...range(10, 32),              // INT1 .. MONEYN (all classic datatypes)
  40,                            // CON_INBAND (non-expedited attention)
  49, 50, 51,                    // FLTN BITN INT8
  59,                            // WIDETABLE (PARAMFMT2/ROWFMT2/DYNAMIC2/CURDECLARE2)
  61, 62, 63, 64,                // UINT2 UINT4 UINT8 UINTN
  66,                            // NLBIN (unichar/univarchar as LONGBINARY ut 34/35)
  71, 72,                        // DATE TIME
  79,                            // SRVPKTSIZE (let server raise packet size)
  80, 82, 83,                    // UNITEXT SINT1 LARGEIDENT
  86, 87,                        // CURINFO3 DBRPC2
  93, 94,                        // BIGDATETIME USECS
];
const RES_CAPS = [
  33,                            // RES_NOTDSDEBUG
  67,                            // RES_NO_TDSCONTROL
];
function range(a, b) { const r = []; for (let i = a; i <= b; i++) r.push(i); return r; }
function capMask(bits, nbytes) {
  const m = Buffer.alloc(nbytes);
  for (const bit of bits) m[nbytes - 1 - (bit >> 3)] |= 1 << (bit & 7);
  return m;
}
function maskBits(m) {
  const bits = [];
  for (let i = 0; i < m.length; i++) for (let b = 0; b < 8; b++) if (m[i] & (1 << b)) bits.push((m.length - 1 - i) * 8 + b);
  return bits.sort((x, y) => x - y);
}

// ---------------------------------------------------------------- hex helpers
function hexLines(buf, indent = '  ') {
  const out = [];
  for (let i = 0; i < buf.length; i += 16) {
    const s = buf.subarray(i, i + 16);
    const h = [...s].map((b) => b.toString(16).padStart(2, '0')).join(' ');
    const a = [...s].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
    out.push(`${indent}${i.toString(16).padStart(4, '0')}  ${h.padEnd(47)}  ${a}`);
  }
  return out.join('\n');
}

// ---------------------------------------------------------------- transport
// Owns the socket; frames outgoing messages into packets and reassembles
// incoming packets into messages (concatenated bodies up to EOM).
class Transport {
  constructor(sock) {
    this.sock = sock;
    this.packetSize = 512;        // nothing negotiated yet: 512 is the TDS default
    this.rx = Buffer.alloc(0);
    this.waiter = null;
    this.closed = false;
    this.log = [];                // [{dir, header, bytes, note}]
    this.note = '';
    sock.on('data', (d) => { this.rx = Buffer.concat([this.rx, d]); this.wake(); });
    sock.on('close', () => { this.closed = true; this.wake(); });
    sock.on('error', (e) => { this.error = e; this.closed = true; this.wake(); });
  }
  wake() { const w = this.waiter; this.waiter = null; if (w) w(); }

  // Attach decoded lines to the most recent packet (used by --capture).
  annotate(lines) { const e = this.log.at(-1); if (e) e.decoded = [...(e.decoded || []), ...lines]; }

  record(dir, pkt) {
    this.log.push({ dir, pkt, note: this.note });
    if (opts.hex) console.log(fmtPacket(dir, pkt, this.log.length));
  }

  async readPacket() {
    for (;;) {
      if (this.rx.length >= HDR) {
        const len = this.rx.readUInt16BE(2);
        if (len < HDR) throw new Error(`bad packet length ${len}`);
        if (this.rx.length >= len) {
          const pkt = this.rx.subarray(0, len);
          this.rx = this.rx.subarray(len);
          this.record('S->C', pkt);
          return { type: pkt[0], status: pkt[1], length: len, channel: pkt.readUInt16BE(4),
                   packetNo: pkt[6], window: pkt[7], body: pkt.subarray(HDR) };
        }
      }
      if (this.closed) throw this.error || new Error('connection closed by server');
      await new Promise((r) => { this.waiter = r; });
    }
  }

  // Read packets until one carries EOM; return the reassembled message.
  async readMessage() {
    const packets = [];
    let p;
    do { p = await this.readPacket(); packets.push(p); } while (!(p.status & ST.EOM));
    return { packets, body: Buffer.concat(packets.map((x) => x.body)),
             attnAck: packets.some((x) => x.status & ST.ATTNACK) };
  }

  // Split payload into packets of at most packetSize bytes (header
  // included); EOM goes on the last one. Channel/packet#/window stay 0.
  sendMessage(type, payload, { packetSize = this.packetSize, extraStatus = 0 } = {}) {
    const room = packetSize - HDR;
    let off = 0;
    do {
      const chunk = payload.subarray(off, off + room);
      off += chunk.length;
      const last = off >= payload.length;
      const pkt = Buffer.alloc(HDR + chunk.length);
      pkt[0] = type;
      pkt[1] = (last ? ST.EOM : 0) | extraStatus;
      pkt.writeUInt16BE(pkt.length, 2);
      // bytes 4..7: channel(2)=0, packet#=0, window=0
      chunk.copy(pkt, HDR);
      this.record('C->S', pkt);
      this.sock.write(pkt);
    } while (off < payload.length);
  }
}

function fmtPacket(dir, pkt, n) {
  const type = pkt[0], status = pkt[1];
  const flags = [];
  if (status & ST.EOM) flags.push('EOM');
  if (status & ST.ATTNACK) flags.push('ATTNACK');
  if (status & ST.ATTN) flags.push('ATTN');
  if (status & ST.EVENT) flags.push('EVENT');
  return `${dir === 'C->S' ? '>>>' : '<<<'} ${dir} #${n} type=0x${type.toString(16).padStart(2, '0')}(${BUFNAME[type] || '?'}) ` +
    `status=0x${status.toString(16).padStart(2, '0')}(${flags.join('|') || '-'}) len=${pkt.readUInt16BE(2)} ` +
    `chan=${pkt.readUInt16BE(4)} pkt#=${pkt[6]} win=${pkt[7]}\n${hexLines(pkt)}`;
}

// ---------------------------------------------------------------- writers
class W {
  constructor() { this.parts = []; }
  u8(v) { this.parts.push(Buffer.from([v & 0xff])); return this; }
  u16(v) { const b = Buffer.alloc(2); b.writeUInt16LE(v); this.parts.push(b); return this; }
  u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); this.parts.push(b); return this; }
  bytes(b) { this.parts.push(Buffer.from(b)); return this; }
  done() { return Buffer.concat(this.parts); }
}

// ---------------------------------------------------------------- login record
// 568 bytes; see the offset table in the doc. Every string field is a fixed
// array followed by a 1-byte "used length".
function buildLoginRecord({ hostname, user, password, hostproc, app, server, charset, packetSize,
                            language, secLogin }) {
  const b = Buffer.alloc(568);
  let p = 0;
  const str = (s, max) => {
    const bytes = Buffer.from(s, 'latin1');
    if (bytes.length > max) throw new Error(`login field too long (${bytes.length} > ${max}): ${s}`);
    bytes.copy(b, p);
    b[p + max] = bytes.length;
    p += max + 1;
  };
  str(hostname, 30);                 //   0 lhostname / 30 lhostnlen
  str(user, 30);                     //  31 lusername / 61 lusernlen
  str(secLogin ? '' : password, 30); //  62 lpw       / 92 lpwnlen
  str(hostproc, 30);                 //  93 lhostproc / 123 lhplen
  b[p++] = 3;    // 124 lint2  TDS_INT2_LSB_LO  (little-endian 2-byte ints)
  b[p++] = 1;    // 125 lint4  TDS_INT4_LSB_LO  (little-endian 4-byte ints)
  b[p++] = 6;    // 126 lchar  TDS_CHAR_ASCII
  b[p++] = 10;   // 127 lflt   TDS_FLT_IEEE_LO  (little-endian IEEE doubles)
  b[p++] = 9;    // 128 ldate  TDS_TWO_I4_LSB_LO
  b[p++] = 1;    // 129 lusedb
  b[p++] = 1;    // 130 ldmpld
  b[p++] = 0;    // 131 linterfacespare (TDS_LDEFSQL)
  b[p++] = 0;    // 132 ltype (plain client dialog)
  p += 4;        // 133 lbufsize[4] (unused, zero)
  p += 3;        // 137 lspare[3]
  str(app, 30);                      // 140 lappname  / 170 lappnlen
  str(server, 30);                   // 171 lservname / 201 lservnlen
  // 202 lrempw[255] / 457 lrempwlen: list of (srvnamelen, srvname, pwlen, pw).
  // One entry with empty server name = "universal" remote password.
  if (!secLogin && password) {
    const pw = Buffer.from(password, 'latin1');
    b[p] = 0; b[p + 1] = pw.length; pw.copy(b, p + 2);
    b[p + 255] = pw.length + 2;
  }
  p += 256;
  b.set([5, 0, 0, 0], p); p += 4;    // 458 ltds = 5.0.0.0
  str('node-spike', 10);             // 462 lprogname / 472 lprognlen
  b.set([0, 1, 0, 0], p); p += 4;    // 473 lprogvers 0.1.0.0
  b[p++] = 0;    // 477 lnoshort  TDS_NOCVT_SHORT (keep 4-byte types)
  b[p++] = 13;   // 478 lflt4     TDS_FLT4_IEEE_LO
  b[p++] = 17;   // 479 ldate4    TDS_TWO_I2_LSB_LO
  str(language, 30);                 // 480 llanguage / 510 llanglen
  b[p++] = 1;    // 511 lsetlang (notify via ENVCHANGE)
  p += 2;        // 512 loldsecure[2] -- MUST be zero
  b[p++] = secLogin; // 514 lseclogin
  b[p++] = 0;    // 515 lsecbulk
  b[p++] = 0;    // 516 lhalogin (no HA, no redirect)
  p += 6;        // 517 lhasessionid[6]
  p += 2;        // 523 lsecspare[2]
  str(charset, 30);                  // 525 lcharset / 555 lcharsetlen
  b[p++] = 1;    // 556 lsetcharset (notify)
  str(String(packetSize), 6);        // 557 lpacketsize / 563 lpacketsizelen
  p += 4;        // 564 ldummy[4]
  if (p !== 568) throw new Error(`login record length ${p}`);
  return b;
}

function buildCapabilityToken(reqBits, resBits) {
  const req = capMask(reqBits, 14), res = capMask(resBits, 14);
  const body = new W().u8(1).u8(req.length).bytes(req).u8(2).u8(res.length).bytes(res).done();
  return new W().u8(0xe2).u16(body.length).bytes(body).done();
}

// ---------------------------------------------------------------- token reader
class R {
  constructor(buf) { this.b = buf; this.p = 0; }
  get left() { return this.b.length - this.p; }
  need(n) { if (this.p + n > this.b.length) throw new Error(`truncated token stream (need ${n} at ${this.p}/${this.b.length})`); }
  u8() { this.need(1); return this.b[this.p++]; }
  i8() { this.need(1); return this.b.readInt8(this.p++); }
  u16() { this.need(2); const v = this.b.readUInt16LE(this.p); this.p += 2; return v; }
  i16() { this.need(2); const v = this.b.readInt16LE(this.p); this.p += 2; return v; }
  u32() { this.need(4); const v = this.b.readUInt32LE(this.p); this.p += 4; return v; }
  i32() { this.need(4); const v = this.b.readInt32LE(this.p); this.p += 4; return v; }
  i64() { this.need(8); const v = this.b.readBigInt64LE(this.p); this.p += 8; return v; }
  u64() { this.need(8); const v = this.b.readBigUInt64LE(this.p); this.p += 8; return v; }
  f32() { this.need(4); const v = this.b.readFloatLE(this.p); this.p += 4; return v; }
  f64() { this.need(8); const v = this.b.readDoubleLE(this.p); this.p += 8; return v; }
  bytes(n) { this.need(n); const v = this.b.subarray(this.p, this.p + n); this.p += n; return v; }
  str(n, enc = 'latin1') { return this.bytes(n).toString(enc); }
  bstr() { return this.str(this.u8()); }
}

// Column / parameter format (ROWFMT, ROWFMT2, PARAMFMT, PARAMFMT2)
function readFmt(r, { wide, row }) {
  const f = {};
  if (wide && row) { f.label = r.bstr(); f.catalog = r.bstr(); f.schema = r.bstr(); f.table = r.bstr(); }
  f.name = r.bstr();
  f.status = wide ? r.u32() : r.u8();
  f.usertype = r.i32();
  f.type = r.u8();
  switch (f.type) {
    // fixed-length: no length info
    case 0x30: case 0x34: case 0x38: case 0xbf: case 0xb0: case 0x41: case 0x42: case 0x43:
    case 0x32: case 0x3b: case 0x3e: case 0x3c: case 0x7a: case 0x3d: case 0x3a: case 0x31: case 0x33:
      break;
    // 1-byte max length
    case 0x26: case 0x44: case 0x6d: case 0x6e: case 0x6f: case 0x7b: case 0x93:
    case 0x2f: case 0x27: case 0x2d: case 0x25:
      f.maxLen = r.u8(); break;
    case 0x6c: case 0x6a: // NUMN / DECN: len, precision, scale
      f.maxLen = r.u8(); f.precision = r.u8(); f.scale = r.u8(); break;
    case 0xbb: case 0xbc: // BIGDATETIMEN / BIGTIMEN: len, scale
      f.maxLen = r.u8(); f.scale = r.u8(); break;
    case 0xaf: case 0xe1: // LONGCHAR / LONGBINARY: 4-byte max length
      f.maxLen = r.u32(); break;
    case 0x23: case 0x22: case 0xae: // TEXT / IMAGE / UNITEXT: len + table name
      f.maxLen = r.u32(); f.tableName = r.str(r.u16()); break;
    default:
      throw new Error(`spike does not know datatype 0x${f.type.toString(16)} in format`);
  }
  f.locale = r.bstr();
  return f;
}

const DT_EPOCH = Date.UTC(1900, 0, 1);
function fmtDate(ms) { return new Date(ms).toISOString().replace('T', ' ').replace('Z', ''); }
function datetime8(r) { const days = r.i32(), ticks = r.u32(); return fmtDate(DT_EPOCH + days * 86400000 + Math.round(ticks * 10 / 3)); }
function datetime4(r) { const days = r.u16(), mins = r.u16(); return fmtDate(DT_EPOCH + days * 86400000 + mins * 60000); }

function readValue(r, f, charsetEnc) {
  switch (f.type) {
    case 0x30: return r.u8();
    case 0xb0: return r.i8();
    case 0x34: return r.i16();
    case 0x38: return r.i32();
    case 0xbf: return r.i64();
    case 0x41: return r.u16();
    case 0x42: return r.u32();
    case 0x43: return r.u64();
    case 0x32: return r.u8() !== 0;
    case 0x3b: return r.f32();
    case 0x3e: return r.f64();
    case 0x3d: return datetime8(r);
    case 0x3a: return datetime4(r);
    case 0x26: case 0x44: { // INTN / UINTN
      const n = r.u8();
      if (n === 0) return null;
      const s = f.type === 0x26;
      return n === 1 ? r.u8() : n === 2 ? (s ? r.i16() : r.u16()) : n === 4 ? (s ? r.i32() : r.u32()) : (s ? r.i64() : r.u64());
    }
    case 0x6d: { const n = r.u8(); return n === 0 ? null : n === 4 ? r.f32() : r.f64(); }
    case 0x6f: { const n = r.u8(); return n === 0 ? null : n === 4 ? datetime4(r) : datetime8(r); }
    case 0x2f: case 0x27: { const n = r.u8(); return n === 0 ? null : r.str(n, charsetEnc); }
    case 0x2d: case 0x25: { const n = r.u8(); return n === 0 ? null : r.bytes(n); }
    case 0xaf: { const n = r.u32(); return r.str(n, charsetEnc); }
    case 0xe1: { const n = r.u32(); return r.bytes(n); }
    case 0x6c: case 0x6a: { // NUMN/DECN: sign byte + big-endian magnitude
      const n = r.u8(); if (n === 0) return null;
      const bs = r.bytes(n); let v = 0n;
      for (const x of bs.subarray(1)) v = (v << 8n) | BigInt(x);
      const s = v.toString().padStart(f.scale + 1, '0');
      const txt = f.scale ? `${s.slice(0, -f.scale)}.${s.slice(-f.scale)}` : s;
      return (bs[0] ? '-' : '') + txt;
    }
    case 0xbb: case 0xbc: { const n = r.u8(); return n === 0 ? null : `raw:${r.u64()}`; }
    default:
      throw new Error(`spike cannot decode datatype 0x${f.type.toString(16)}`);
  }
}

// Fallback skipper using the token-class bit rules (spec section 5.2).
function skipUnknown(r, t) {
  if ((t & 0x30) === 0x30) { r.bytes([1, 2, 4, 8][(t >> 2) & 3]); return; }      // fixed length
  const hi = t & 0xf0, six = t & 0xfc;
  if (hi === 0xa0 || hi === 0xe0 || hi === 0x80) { r.bytes(r.u16()); return; }      // 2-byte length
  if (six === 0x20 || six === 0x60) { r.bytes(r.u32()); return; }                   // 4-byte length
  if ([0x24, 0x28, 0x64, 0x68].includes(six)) { r.bytes(r.u8()); return; }          // 1-byte length
  throw new Error(`cannot skip token 0x${t.toString(16)}`);
}

// Parse one complete server message into an array of token objects.
// `ctx` carries the current row/param formats between messages.
function parseTokens(buf, ctx) {
  const r = new R(buf), out = [];
  while (r.left > 0) {
    const t = r.u8();
    switch (t) {
      case 0xad: { // LOGINACK
        const len = r.u16(), end = r.p + len;
        const tok = { tok: 'LOGINACK', status: r.u8(), tdsVersion: [...r.bytes(4)].join('.'), progName: r.bstr(),
                      progVersion: [...r.bytes(4)].join('.') };
        r.p = end; out.push(tok); break;
      }
      case 0xe3: { // ENVCHANGE
        const len = r.u16(), end = r.p + len;
        while (r.p < end) out.push({ tok: 'ENVCHANGE', type: r.u8(), newValue: r.bstr(), oldValue: r.bstr() });
        break;
      }
      case 0xe5: { // EED
        const len = r.u16(), end = r.p + len;
        const tok = { tok: 'EED', msgNumber: r.u32(), state: r.u8(), severity: r.u8() };
        tok.sqlState = r.bstr(); tok.status = r.u8(); tok.tranState = r.u16();
        tok.message = r.str(r.u16()).replace(/\n$/, ''); tok.server = r.bstr(); tok.proc = r.bstr(); tok.line = r.u16();
        r.p = end; out.push(tok); break;
      }
      case 0xaa: case 0xab: { // ERROR / INFO (obsolete, only with RES_NOEED)
        const len = r.u16(), end = r.p + len;
        const tok = { tok: t === 0xaa ? 'ERROR' : 'INFO', msgNumber: r.u32(), state: r.u8(), severity: r.u8(), message: r.str(r.u16()) };
        r.p = end; out.push(tok); break;
      }
      case 0x65: { // MSG
        const len = r.u8(), end = r.p + len;
        const tok = { tok: 'MSG', status: r.u8(), msgId: r.u16() };
        r.p = end; out.push(tok); break;
      }
      case 0xec: case 0x20: { // PARAMFMT / PARAMFMT2
        const wide = t === 0x20;
        const len = wide ? r.u32() : r.u16(), end = r.p + len;
        const n = r.u16(), fmts = [];
        for (let i = 0; i < n; i++) fmts.push(readFmt(r, { wide, row: false }));
        r.p = end; ctx.paramFmts = fmts; out.push({ tok: wide ? 'PARAMFMT2' : 'PARAMFMT', fmts }); break;
      }
      case 0xd7: { // PARAMS
        out.push({ tok: 'PARAMS', values: ctx.paramFmts.map((f) => readValue(r, f, ctx.enc)) }); break;
      }
      case 0xee: case 0x61: { // ROWFMT / ROWFMT2
        const wide = t === 0x61;
        const len = wide ? r.u32() : r.u16(), end = r.p + len;
        const n = r.u16(), fmts = [];
        for (let i = 0; i < n; i++) fmts.push(readFmt(r, { wide, row: true }));
        r.p = end; ctx.rowFmts = fmts; out.push({ tok: wide ? 'ROWFMT2' : 'ROWFMT', fmts }); break;
      }
      case 0xd1: { // ROW
        out.push({ tok: 'ROW', values: ctx.rowFmts.map((f) => readValue(r, f, ctx.enc)) }); break;
      }
      case 0xe2: { // CAPABILITY
        const len = r.u16(), end = r.p + len, caps = {};
        while (r.p < end) { const type = r.u8(); caps[type] = Buffer.from(r.bytes(r.u8())); }
        out.push({ tok: 'CAPABILITY', caps }); break;
      }
      case 0xfd: case 0xfe: case 0xff: { // DONE / DONEPROC / DONEINPROC
        out.push({ tok: { 0xfd: 'DONE', 0xfe: 'DONEPROC', 0xff: 'DONEINPROC' }[t], status: r.u16(), tranState: r.u16(), count: r.i32() });
        break;
      }
      case 0x79: out.push({ tok: 'RETURNSTATUS', value: r.i32() }); break;
      default: {
        const at = r.p - 1;
        skipUnknown(r, t);
        out.push({ tok: `0x${t.toString(16)}(skipped ${r.p - at} bytes)` });
      }
    }
  }
  return out;
}

function describe(tok) {
  switch (tok.tok) {
    case 'LOGINACK': return `LOGINACK status=${tok.status}(${LOG_STATUS[tok.status] || '?'}) tds=${tok.tdsVersion} prog="${tok.progName}" ${tok.progVersion}`;
    case 'ENVCHANGE': return `ENVCHANGE ${ENV_TYPE[tok.type] || tok.type}: "${tok.oldValue}" -> "${tok.newValue}"`;
    case 'EED': return `EED msg=${tok.msgNumber} sev=${tok.severity} state=${tok.state} sqlstate=${tok.sqlState} status=0x${tok.status.toString(16)} srv=${tok.server}: ${tok.message}`;
    case 'MSG': return `MSG status=${tok.status} id=${tok.msgId}`;
    case 'PARAMFMT': case 'PARAMFMT2': case 'ROWFMT': case 'ROWFMT2':
      return `${tok.tok} ` + tok.fmts.map((f) => `[${f.label ?? f.name}${f.table ? ` tbl=${f.table}` : ''} type=0x${f.type.toString(16)} ut=${f.usertype}${f.maxLen !== undefined ? ` max=${f.maxLen}` : ''} st=0x${f.status.toString(16)}]`).join(' ');
    case 'PARAMS': case 'ROW':
      return `${tok.tok} ` + JSON.stringify(tok.values.map((v) => (Buffer.isBuffer(v) ? `<${v.length} bytes>` : typeof v === 'bigint' ? v.toString() : v)));
    case 'CAPABILITY': return `CAPABILITY ` + Object.entries(tok.caps).map(([k, v]) => `type${k}(${v.length}B)=${v.toString('hex')}`).join(' ');
    case 'DONE': case 'DONEPROC': case 'DONEINPROC': {
      const names = [[1, 'MORE'], [2, 'ERROR'], [4, 'INXACT'], [8, 'PROC'], [0x10, 'COUNT'], [0x20, 'ATTN'], [0x40, 'EVENT']]
        .filter(([b]) => tok.status & b).map(([, n]) => n);
      return `${tok.tok} status=0x${tok.status.toString(16)}(${names.join('|') || 'FINAL'}) tran=${tok.tranState} count=${tok.count}`;
    }
    default: return JSON.stringify(tok);
  }
}

// ---------------------------------------------------------------- encryption
function rsaOaepSha1(pem, nonce, secret) {
  return crypto.publicEncrypt(
    { key: pem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
    Buffer.concat([nonce, secret]),
  );
}
// MSG(HASARGS, id) + PARAMFMT + PARAMS, as sent during negotiation.
function msgToken(id) { return new W().u8(0x65).u8(3).u8(1).u16(id).done(); }
function paramFmtLongBinary() { // 1 param: LONGBINARY, max 0x7fffffff
  return new W().u8(0xec).u16(2 + 12).u16(1).u8(0).u8(0).u32(0).u8(0xe1).u32(0x7fffffff).u8(0).done();
}
function paramsLongBinary(data) { return new W().u8(0xd7).u32(data.length).bytes(data).done(); }
function paramFmtRemPwd() { // 2 params: VARCHAR(255) server name, LONGBINARY password
  return new W().u8(0xec).u16(2 + 9 + 12).u16(2)
    .u8(0).u8(0).u32(0).u8(0x27).u8(255).u8(0)
    .u8(0).u8(0).u32(0).u8(0xe1).u32(0x7fffffff).u8(0).done();
}

// ---------------------------------------------------------------- main flow
async function main() {
  const sock = net.connect({ host: opts.host, port: opts.port });
  await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
  sock.setNoDelay(true);
  const tx = new Transport(sock);
  const ctx = { enc: opts.charset === 'utf8' ? 'utf8' : 'latin1' };
  console.log(`connected to ${opts.host}:${opts.port}`);

  // -- 1. login record + capability token in TDS_BUF_LOGIN packets
  const secLogin = opts.encrypt ? (0x01 | 0x20 | 0x80) : 0; // ENCRYPT|ENCRYPT2|ENCRYPT3 like CT-Lib -X
  const login = buildLoginRecord({
    hostname: os.hostname().slice(0, 30), user: opts.user, password: opts.password,
    hostproc: String(process.pid), app: 'login-spike', server: opts['server-name'],
    charset: opts.charset, packetSize: opts['packet-size'], language: 'us_english', secLogin,
  });
  const reqCaps = opts['odce-cap'] ? [...REQ_CAPS, 106] : REQ_CAPS;
  const caps = buildCapabilityToken(reqCaps, RES_CAPS);
  console.log(`sending login (${login.length} B record + ${caps.length} B capability), lseclogin=0x${secLogin.toString(16)}`);
  console.log(`  request caps  ${capMask(reqCaps, 14).toString('hex')}`);
  console.log(`  response caps ${capMask(RES_CAPS, 14).toString('hex')}`);
  tx.note = 'login';
  tx.sendMessage(BUF.LOGIN, Buffer.concat([login, caps]), { packetSize: opts['login-one-packet'] ? 1024 : 512 });
  tx.annotate([`login record (568 B, offsets 0..567 across the packets above) + CAPABILITY token (${caps.length} B)`,
    `CAPABILITY request bits [${reqCaps.join(',')}]`, `CAPABILITY response bits [${RES_CAPS.join(',')}]`]);

  // -- 2. read login response (possibly a negotiation round first)
  let msg = await tx.readMessage();
  let toks = parseTokens(msg.body, ctx);
  console.log(`<- login response: ${msg.packets.length} packet(s), types ${msg.packets.map((p) => '0x' + p.type.toString(16)).join(',')}`);
  showTokens(tx, toks);
  let ack = toks.find((t) => t.tok === 'LOGINACK');

  // LOGINACK status may carry 0x80 (TDS_LOG_SECSESS_ACK); compare the low 7 bits.
  if (ack && (ack.status & 0x7f) === 7) {
    // Negotiated (encrypted password) login.
    const m = toks.find((t) => t.tok === 'MSG');
    const p = toks.find((t) => t.tok === 'PARAMS');
    if (!m || !p) throw new Error('NEGOTIATE without MSG/PARAMS');
    if (m.msgId !== TDS_MSG_SEC_ENCRYPT3 && m.msgId !== TDS_MSG_SEC_ENCRYPT4) throw new Error(`unsupported security message ${m.msgId}`);
    const [cipherSuite, pemBytes, nonce] = p.values;
    if (cipherSuite !== 1) throw new Error(`unsupported cipher suite ${cipherSuite}`);
    const pem = pemBytes.toString('latin1').replace(/\0+$/, '');
    const keyInfo = crypto.createPublicKey(pem).asymmetricKeyDetails;
    console.log(`negotiation: MSG ${m.msgId === 30 ? 'TDS_MSG_SEC_ENCRYPT3' : 'TDS_MSG_SEC_ENCRYPT4'}, cipher suite ${cipherSuite}, ` +
      `RSA-${keyInfo.modulusLength} key (${pemBytes.length} B PEM), nonce ${nonce.length} B`);
    const encPw = rsaOaepSha1(pem, nonce, Buffer.from(opts.password, 'latin1'));
    const parts = [
      msgToken(TDS_MSG_SEC_LOGPWD3), paramFmtLongBinary(), paramsLongBinary(encPw),
      // remote password list: one "universal" entry (empty name, same password)
      msgToken(TDS_MSG_SEC_REMPWD3), paramFmtRemPwd(),
      new W().u8(0xd7).u8(0).u32(encPw.length).bytes(encPw).done(),
    ];
    if (m.msgId === TDS_MSG_SEC_ENCRYPT4) {
      // ENCRYPT4 additionally expects a session key for on-demand command
      // encryption (AES-256 key, RSA-OAEP encrypted with the same nonce).
      const symKey = crypto.randomBytes(32);
      parts.push(msgToken(TDS_MSG_SEC_SYMKEY), paramFmtLongBinary(), paramsLongBinary(rsaOaepSha1(pem, nonce, symKey)));
    }
    tx.note = 'negotiation reply';
    tx.sendMessage(BUF.NORMAL, Buffer.concat(parts)); // still 512-byte packets
    tx.annotate([`MSG(LOGPWD3) PARAMFMT(LONGBINARY) PARAMS(${encPw.length} B RSA-OAEP ciphertext)`,
      'MSG(REMPWD3) PARAMFMT(VARCHAR,LONGBINARY) PARAMS("", same ciphertext)',
      ...(m.msgId === TDS_MSG_SEC_ENCRYPT4 ? ['MSG(SYMKEY) PARAMFMT(LONGBINARY) PARAMS(RSA-OAEP(nonce||32-byte AES key))'] : [])]);
    msg = await tx.readMessage();
    toks = parseTokens(msg.body, ctx);
    console.log(`<- negotiation result: ${msg.packets.length} packet(s)`);
    showTokens(tx, toks);
    ack = toks.find((t) => t.tok === 'LOGINACK');
  }

  if (!ack || (ack.status & 0x7f) !== 5) {
    console.error(`LOGIN FAILED (${ack ? LOG_STATUS[ack.status] : 'no LOGINACK'})`);
    await writeCapture(tx);
    sock.destroy();
    process.exitCode = 1;
    return;
  }
  const done = toks.filter((t) => t.tok === 'DONE').pop();
  if (!done || (done.status & 1)) throw new Error('login response did not end with DONE(FINAL)');
  for (const t of toks) {
    if (t.tok === 'ENVCHANGE' && t.type === 4) tx.packetSize = Number(t.newValue);
    if (t.tok === 'CAPABILITY') {
      const granted = maskBits(t.caps[1]), asked = reqCaps;
      console.log(`  server dropped request caps: [${asked.filter((b) => !granted.includes(b)).join(',')}]`);
      const grantedRes = maskBits(t.caps[2] || Buffer.alloc(0));
      console.log(`  server honoured response caps: [${grantedRes.join(',')}] of [${RES_CAPS.join(',')}]`);
    }
  }
  console.log(`LOGIN OK; packet size now ${tx.packetSize}`);

  // -- 3. language command
  await runQuery(tx, ctx, opts.query);

  // -- 4. optional cancel demonstration
  if (opts.cancel) await cancelDemo(tx, ctx);

  // -- 5. logout: TDS_LOGOUT token, server answers DONE then closes
  tx.note = 'logout';
  tx.sendMessage(BUF.NORMAL, Buffer.from([0x71, 0x00]));
  tx.annotate(['LOGOUT token (0x71) options=0']);
  msg = await tx.readMessage();
  showTokens(tx, parseTokens(msg.body, ctx), '<- logout: ');
  await new Promise((r) => (tx.closed ? r() : sock.once('close', r)));
  console.log('server closed the connection after logout');
  await writeCapture(tx);
}

// Print decoded tokens and attach them to the capture.
function showTokens(tx, toks, prefix = '   ') {
  const lines = toks.map(describe);
  for (const l of lines) console.log(prefix + l);
  tx.annotate(lines);
}

function languageToken(sql, enc = 'latin1') {
  const text = Buffer.from(sql, enc); // must match the negotiated client charset
  return new W().u8(0x21).u32(text.length + 1).u8(0 /* no params */).bytes(text).done();
}

async function runQuery(tx, ctx, sql) {
  console.log(`-> LANGUAGE: ${sql}`);
  tx.note = `query: ${sql}`;
  tx.sendMessage(BUF.NORMAL, languageToken(sql, ctx.enc));
  tx.annotate([`LANGUAGE token (0x21) len=${Buffer.byteLength(sql, ctx.enc) + 1} status=0: ${sql}`]);
  const msg = await tx.readMessage();
  const toks = parseTokens(msg.body, ctx);
  showTokens(tx, toks);
  const rows = toks.filter((t) => t.tok === 'ROW');
  const fmt = toks.find((t) => t.tok === 'ROWFMT' || t.tok === 'ROWFMT2');
  if (fmt) {
    for (const row of rows) {
      const o = {};
      fmt.fmts.forEach((f, i) => { o[f.label || f.name] = row.values[i]; });
      console.log('ROW:', o);
    }
  }
  return toks;
}

// Send a slow batch, then an attention packet; read until acknowledged.
async function cancelDemo(tx, ctx) {
  const sql = "waitfor delay '00:00:05' select 'not cancelled' as x";
  console.log(`-> LANGUAGE (to be cancelled): ${sql}`);
  tx.note = 'slow query';
  tx.sendMessage(BUF.NORMAL, languageToken(sql));
  await new Promise((r) => setTimeout(r, 300));
  console.log('-> ATTENTION (type 0x06, status ATTN|EOM, header only)');
  tx.note = 'attention';
  const t0 = Date.now();
  // Header-only packet: sendMessage would emit a body; build it by hand.
  const attn = Buffer.from([BUF.ATTN, ST.ATTN | ST.EOM, 0x00, 0x08, 0, 0, 0, 0]);
  tx.record('C->S', attn);
  tx.sock.write(attn);
  for (;;) {
    const msg = await tx.readMessage();
    const toks = msg.body.length ? parseTokens(msg.body, ctx) : [];
    const doneAttn = toks.some((t) => t.tok.startsWith('DONE') && (t.status & 0x20));
    console.log(`<- ${msg.packets.length} packet(s) status=${msg.packets.map((p) => '0x' + p.status.toString(16)).join(',')} ` +
      `body=${msg.body.length}B attnAckBit=${msg.attnAck} doneAttn=${doneAttn}`);
    showTokens(tx, toks);
    if (msg.attnAck || doneAttn) { console.log(`cancel acknowledged after ${Date.now() - t0} ms`); break; }
  }
  await runQuery(tx, ctx, "select 'still usable' as after_cancel");
}

async function writeCapture(tx) {
  if (!opts.capture) return;
  const lines = [
    `# TDS 5.0 capture written by spike/login-spike.mjs on ${new Date().toISOString()}`,
    `# server ${opts.host}:${opts.port}  user=${opts.user}  encrypt=${opts.encrypt}  charset=${opts.charset}  requested packet size=${opts['packet-size']}`,
    '# Each block is ONE TDS packet exactly as it crossed the wire (8-byte header included).',
    '# ">>> C->S" = client to server, "<<< S->C" = server to client. Header: type, status, length (BE),',
    '# channel (BE), packet#, window. Token fields inside bodies are little-endian (lint2=3, lint4=1).',
    '',
  ];
  let note = null;
  tx.log.forEach((e, i) => {
    if (e.note !== note) { lines.push(`## ---- ${e.note} ----`); note = e.note; }
    lines.push(fmtPacket(e.dir, e.pkt, i + 1));
    if (e.decoded) lines.push(...e.decoded.map((d) => `   = ${d}`));
    lines.push('');
  });
  fs.writeFileSync(opts.capture, lines.join('\n'));
  console.log(`capture written to ${opts.capture} (${tx.log.length} packets)`);
}

// Exported so throwaway experiments can reuse the pieces; main() only runs
// when this file is executed directly.
export {
  Transport, buildLoginRecord, buildCapabilityToken, parseTokens, describe, languageToken,
  capMask, maskBits, rsaOaepSha1, REQ_CAPS, RES_CAPS, BUF, ST, opts,
};
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  parseArgs(process.argv.slice(2));
  main().catch((e) => { console.error('SPIKE ERROR:', e); process.exit(1); });
}
