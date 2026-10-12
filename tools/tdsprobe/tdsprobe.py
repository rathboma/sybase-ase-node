#!/usr/bin/env python3
"""Minimal TDS 5.0 probe client used to verify token-stream behaviour of a
live ASE server.  Written from scratch for this investigation (no code copied
from any reference implementation).  Little-endian client byte order.

A protocol workbench, not part of the driver: it lets you hand-craft request
tokens (LANGUAGE, DYNAMIC, DBRPC, OPTIONCMD, PARAMFMT/PARAMS) with arbitrary
capability bits and prints the decoded response tokens. See README.md.
Connection settings come from ASE_HOST / ASE_PORT / ASE_USER / ASE_PASSWORD."""
import socket, struct, sys, time, select

import os
HOST = os.environ.get('ASE_HOST', '127.0.0.1')
PORT = int(os.environ.get('ASE_PORT', '5000'))
USER = os.environ.get('ASE_USER', 'sa')
PWD = os.environ.get('ASE_PASSWORD', 'sybase')
LDMPLD = [1]

TOKNAMES = {
    0x10: 'CURDECLARE3', 0x20: 'PARAMFMT2', 0x21: 'LANGUAGE', 0x22: 'ORDERBY2', 0x23: 'CURDECLARE2',
    0x2A: 'COLFMTOLD', 0x60: 'DEBUGCMD', 0x61: 'ROWFMT2', 0x62: 'DYNAMIC2', 0x63: 'OPTIONCMD2', 0x65: 'MSG',
    0x71: 'LOGOUT', 0x78: 'OFFSET', 0x79: 'RETURNSTATUS', 0x7C: 'PROCID', 0x80: 'CURCLOSE', 0x81: 'CURDELETE',
    0x82: 'CURFETCH', 0x83: 'CURINFO', 0x84: 'CUROPEN', 0x85: 'CURUPDATE', 0x86: 'CURDECLARE', 0x87: 'CURINFO2',
    0x88: 'CURINFO3', 0xA0: 'COLNAME', 0xA1: 'COLFMT', 0xA2: 'EVENTNOTICE', 0xA4: 'TABNAME', 0xA5: 'COLINFO',
    0xA6: 'OPTIONCMD', 0xA7: 'ALTNAME', 0xA8: 'ALTFMT', 0xA9: 'ORDERBY', 0xAA: 'ERROR', 0xAB: 'INFO',
    0xAC: 'RETURNVALUE', 0xAD: 'LOGINACK', 0xAE: 'CONTROL', 0xAF: 'ALTCONTROL', 0xCA: 'KEY', 0xD1: 'ROW',
    0xD3: 'ALTROW', 0xD7: 'PARAMS', 0xE0: 'RPC', 0xE2: 'CAPABILITY', 0xE3: 'ENVCHANGE', 0xE5: 'EED',
    0xE6: 'DBRPC', 0xE7: 'DYNAMIC', 0xE8: 'DBRPC2', 0xEC: 'PARAMFMT', 0xEE: 'ROWFMT', 0xFD: 'DONE',
    0xFE: 'DONEPROC', 0xFF: 'DONEINPROC',
}

def length_class(tok):
    """Return ('none'|'fixed'|'var', n) per the token-class bit rules."""
    if tok & 0xE0 == 0xC0:
        return ('none', 0)
    if tok & 0x30 == 0x30:
        return ('fixed', {0: 1, 1: 2, 2: 4, 3: 8}[(tok >> 2) & 3])
    if tok in (0x10,):
        return ('var', 4)
    hi = tok & 0xF0
    if hi in (0xA0, 0xE0, 0x80):
        return ('var', 2)
    if tok & 0xFC in (0x20, 0x60):
        return ('var', 4)
    if tok & 0xFC in (0x24, 0x28, 0x64, 0x68):
        return ('var', 1)
    return ('unknown', 0)

# ---------------------------------------------------------------- datatypes
FIXED = {0x30: 1, 0x34: 2, 0x38: 4, 0xBF: 8, 0x3B: 4, 0x3E: 8, 0x32: 1, 0x3D: 8, 0x3A: 4, 0x3C: 8,
         0x7A: 4, 0x31: 4, 0x33: 4, 0x41: 2, 0x42: 4, 0x43: 8, 0xB0: 1, 0x1F: 0}
BYTE_LEN = {0x26, 0x44, 0x6D, 0x6E, 0x6F, 0x7B, 0x93, 0x2F, 0x27, 0x2D, 0x25, 0x67, 0x68}
LONG_LEN = {0xAF, 0xE1}
TEXTLIKE = {0x23, 0x22, 0xAE, 0xA3}
NUMERIC = {0x6A, 0x6C}
BIGDT = {0xBB, 0xBC}

class R:
    def __init__(self, b, p=0):
        self.b, self.p = b, p
    def take(self, n):
        if self.p + n > len(self.b):
            raise EOFError('need %d at %d/%d' % (n, self.p, len(self.b)))
        v = self.b[self.p:self.p + n]; self.p += n; return v
    def u8(self): return self.take(1)[0]
    def u16(self): return struct.unpack('<H', self.take(2))[0]
    def i16(self): return struct.unpack('<h', self.take(2))[0]
    def u32(self): return struct.unpack('<I', self.take(4))[0]
    def i32(self): return struct.unpack('<i', self.take(4))[0]
    def bstr(self): return self.take(self.u8()).decode('latin1')

def read_typeinfo(r, col):
    t = col['type'] = r.u8()
    if t in FIXED:
        col['maxlen'] = FIXED[t]
    elif t in BYTE_LEN:
        col['maxlen'] = r.u8()
    elif t in LONG_LEN:
        col['maxlen'] = r.u32()
    elif t in TEXTLIKE:
        col['maxlen'] = r.u32(); col['objname'] = r.take(r.u16()).decode('latin1')
    elif t in NUMERIC:
        col['maxlen'] = r.u8(); col['prec'] = r.u8(); col['scale'] = r.u8()
    elif t in BIGDT:
        col['maxlen'] = r.u8(); col['prec'] = r.u8()
    elif t == 0x24:
        col['blobtype'] = r.u8(); col['classid'] = r.take(r.u16())
    else:
        raise ValueError('unknown datatype 0x%02x' % t)

def read_value(r, col):
    if col['status'] & 0x08:
        cs = r.u8()
        if cs & 1:
            return None
    t = col['type']
    if t in FIXED:
        raw = r.take(FIXED[t])
    elif t in BYTE_LEN or t in NUMERIC or t in BIGDT:
        n = r.u8(); raw = r.take(n) if n else None
    elif t in LONG_LEN:
        n = r.u32(); raw = r.take(n) if n else None
    elif t in TEXTLIKE:
        tp = r.u8()
        if tp == 0:
            return None
        r.take(tp); r.take(8); raw = r.take(r.u32())
    else:
        raise ValueError('cannot decode 0x%02x' % t)
    if raw is None:
        return None
    if t in (0x30, 0x34, 0x38, 0xBF, 0x26, 0x41, 0x42, 0x43, 0x44, 0xB0) and len(raw) in (1, 2, 4, 8):
        signed = t not in (0x30, 0x41, 0x42, 0x43, 0x44) and not (t == 0x26 and len(raw) == 1)
        return int.from_bytes(raw, 'little', signed=signed)
    if t in (0x2F, 0x27, 0xAF, 0x23):
        return raw.decode('latin1')
    return raw.hex()

def read_fmt(r, wide, kind):
    n = r.u16(); cols = []
    for _ in range(n):
        c = {}
        if kind == 'row' and wide:
            c['label'] = r.bstr(); c['catalog'] = r.bstr(); c['schema'] = r.bstr(); c['table'] = r.bstr()
        c['name'] = r.bstr()
        c['status'] = r.u32() if wide else r.u8()
        c['usertype'] = r.i32()
        read_typeinfo(r, c)
        c['locale'] = r.bstr()
        cols.append(c)
    return cols

def parse(buf, state=None, verbose=True):
    """Decode a complete response; returns list of (name, detail)."""
    st = state if state is not None else {}
    r = R(buf); out = []
    while r.p < len(buf):
        start = r.p
        tok = r.u8(); name = TOKNAMES.get(tok, '0x%02x' % tok)
        d = None
        if tok in (0xFD, 0xFE, 0xFF):
            s, ts, cnt = struct.unpack('<HHi', r.take(8))
            flags = [n for b, n in [(1, 'MORE'), (2, 'ERROR'), (4, 'INXACT'), (8, 'PROC'), (0x10, 'COUNT'), (0x20, 'ATTN'), (0x40, 'EVENT'), (0x80, 'CUMULATIVE')] if s & b]
            d = 'status=0x%04x[%s] transtate=%d count=%d' % (s, '|'.join(flags) or 'FINAL', ts, cnt)
        elif tok == 0x79:
            d = 'value=%d' % r.i32()
        elif tok in (0xEE, 0x61, 0xEC, 0x20):
            ln = r.u32() if tok in (0x61, 0x20) else r.u16()
            end = r.p + ln
            sub = R(buf[:end], r.p)
            cols = read_fmt(sub, tok in (0x61, 0x20), 'row' if tok in (0xEE, 0x61) else 'param')
            assert sub.p == end, (sub.p, end)
            r.p = end
            st['fmt'] = cols
            d = 'len=%d cols=%s' % (ln, [(c.get('label'), c['name'], hex(c['type']), c.get('maxlen'), hex(c['status']), c['usertype']) for c in cols])
        elif tok in (0xD1, 0xD7):
            vals = [read_value(r, c) for c in st['fmt']]
            d = repr(vals)
        elif tok == 0xA8:
            ln = r.u16(); end = r.p + ln
            cid = r.u16(); nops = r.u8(); cols = []
            for _ in range(nops):
                c = {'op': r.u8(), 'opcol': r.u8(), 'status': 0, 'usertype': r.i32()}
                read_typeinfo(r, c); c['locale'] = r.bstr(); cols.append(c)
            nby = r.u8(); by = list(r.take(nby))
            assert r.p == end
            st.setdefault('alt', {})[cid] = cols
            d = 'id=%d ops=%s by=%s' % (cid, [(hex(c['op']), c['opcol'], hex(c['type'])) for c in cols], by)
        elif tok == 0xD3:
            cid = r.u16(); vals = [read_value(r, c) for c in st['alt'][cid]]
            d = 'id=%d %r' % (cid, vals)
        elif tok == 0xE5 or tok in (0xAA, 0xAB):
            ln = r.u16(); end = r.p + ln
            num = r.u32(); state_ = r.u8(); cls = r.u8()
            if tok == 0xE5:
                sqlst = r.take(r.u8()); status = r.u8(); tran = r.u16()
            else:
                sqlst = b''; status = None; tran = None
            msg = r.take(r.u16()).decode('latin1'); srv = r.bstr(); proc = r.bstr(); line = r.u16()
            extra = buf[r.p:end]; r.p = end
            d = 'msg=%d state=%d class=%d sqlstate=%r status=%r transtate=%r srv=%r proc=%r line=%d extra=%s text=%r' % (
                num, state_, cls, sqlst, status, tran, srv, proc, line, extra.hex(), msg)
        elif tok == 0xE3:
            ln = r.u16(); end = r.p + ln; items = []
            while r.p < end:
                typ = r.u8(); new = r.bstr(); old = r.bstr(); items.append((typ, new, old))
            d = repr(items)
        elif tok == 0xE7 or tok == 0x62:
            ln = r.u32() if tok == 0x62 else r.u16(); end = r.p + ln
            typ = r.u8(); status = r.u8(); idv = r.bstr(); rest = buf[r.p:end]; r.p = end
            d = 'type=0x%02x status=0x%02x id=%r rest=%s' % (typ, status, idv, rest.hex())
        elif tok == 0xA6:
            ln = r.u16(); end = r.p + ln
            cmd = r.u8(); opt = r.u8(); arg = r.take(r.u8()); r.p = end
            d = 'cmd=%d option=%d arg=%s' % (cmd, opt, arg.hex())
        elif tok == 0xA9:
            n = r.u16(); d = 'cols=%s' % list(r.take(n))
        elif tok == 0x22:
            ln = r.u32(); end = r.p + ln; n = r.u16(); d = 'cols=%s' % [r.u16() for _ in range(n)]; r.p = end
        else:
            cls, n = length_class(tok)
            if cls == 'fixed':
                d = 'fixed %s' % r.take(n).hex()
            elif cls == 'var':
                ln = {1: r.u8, 2: r.u16, 4: r.u32}[n]()
                d = 'len=%d %s' % (ln, r.take(ln).hex()[:160])
            else:
                d = 'UNPARSEABLE rest=%s' % buf[r.p:].hex()[:200]
                out.append((name, d)); break
        out.append((name, d))
        if verbose:
            print('  %-11s %s' % (name, d))
    return out

# ---------------------------------------------------------------- transport
def setbits(mask_len, bits):
    m = bytearray(mask_len)
    for b in bits:
        m[mask_len - 1 - b // 8] |= 1 << (b % 8)
    return bytes(m)

DEFAULT_REQ = [1, 2, 4, 5, 6, 7, 8, 9] + list(range(10, 33)) + [40, 44, 45, 46, 49, 50, 51, 52, 59, 61, 62, 63, 64,
               65, 66, 67, 71, 72, 74, 75, 76, 77, 78, 79, 80, 82, 83, 85, 86, 87, 93, 94]

class Conn:
    def __init__(self, req=None, res=(), pktsize=2048, charset='iso_1', appname='tdsprobe', verbose=True):
        self.s = socket.create_connection((HOST, PORT))
        self.pkt = 512
        self.verbose = verbose
        self.login(req if req is not None else DEFAULT_REQ, res, pktsize, charset, appname)

    def send(self, ptype, payload, status_extra=0):
        body = self.pkt - 8
        chunks = [payload[i:i + body] for i in range(0, len(payload), body)] or [b'']
        for i, c in enumerate(chunks):
            st = (1 if i == len(chunks) - 1 else 0) | status_extra
            self.s.sendall(struct.pack('>BBHHBB', ptype, st, len(c) + 8, 0, 0, 0) + c)

    def recv_exact(self, n):
        b = b''
        while len(b) < n:
            x = self.s.recv(n - len(b))
            if not x:
                raise EOFError('socket closed')
            b += x
        return b

    def read_message(self, timeout=None):
        """Read packets until EOM; return (headers, payload)."""
        hdrs, data = [], b''
        while True:
            if timeout is not None:
                rd, _, _ = select.select([self.s], [], [], timeout)
                if not rd:
                    return hdrs, data, False
            h = self.recv_exact(8)
            t, st, ln, ch, pn, win = struct.unpack('>BBHHBB', h)
            p = self.recv_exact(ln - 8)
            hdrs.append((t, st, ln)); data += p
            if st & 1:
                return hdrs, data, True

    def login(self, req, res, pktsize, charset, appname):
        def fs(s, n):
            s = s.encode('latin1'); return s + b'\0' * (n - len(s)) + bytes([len(s)])
        L = b''
        L += fs('probehost', 30) + fs(USER, 30) + fs(PWD, 30) + fs('4242', 30)
        L += bytes([3, 1, 6, 10, 9, 1, LDMPLD[0], 0, 0]) + b'\0' * 4 + b'\0' * 3
        L += fs(appname, 30) + fs('DB_TEST', 30)
        rp = bytes([0, len(PWD)]) + PWD.encode()
        L += rp + b'\0' * (255 - len(rp)) + bytes([len(rp)])
        L += bytes([5, 0, 0, 0]) + fs('tdsprobe', 10) + bytes([1, 0, 0, 0])
        L += bytes([0, 13, 17]) + fs('us_english', 30) + bytes([1])
        L += b'\0\0' + bytes([0, 0, 0]) + b'\0' * 6 + b'\0\0'
        L += fs(charset, 30) + bytes([1]) + fs(str(pktsize), 6) + b'\0' * 4
        reqm = setbits(14, req); resm = setbits(14, res)
        caps = bytes([1, len(reqm)]) + reqm + bytes([2, len(resm)]) + resm
        L += bytes([0xE2]) + struct.pack('<H', len(caps)) + caps
        self.send(2, L)
        hdrs, data, _ = self.read_message()
        if self.verbose:
            print('LOGIN RESPONSE', hdrs)
        toks = parse(data, {}, self.verbose)
        for n, d in toks:
            if n == 'ENVCHANGE':
                for typ, new, old in eval(d):
                    if typ == 4:
                        self.pkt = int(new)
        self.login_tokens = toks

    def lang(self, sql, params=None, status=None):
        """params: list of (name, fmt_bytes_after_name_status, value_bytes, status)."""
        txt = sql.encode('latin1')
        st = status if status is not None else (1 if params else 0)
        p = bytes([0x21]) + struct.pack('<I', len(txt) + 1) + bytes([st]) + txt
        if params:
            p += paramfmt(params) + params_tok(params)
        return p

    def run(self, payload, label=None, timeout=None):
        if label and self.verbose:
            print('== %s' % label)
        self.send(15, payload)
        hdrs, data, ok = self.read_message(timeout)
        if self.verbose:
            print('  [packets: %s]' % [(t, hex(s), l) for t, s, l in hdrs])
        self.state = getattr(self, 'state', {})
        return parse(data, self.state, self.verbose)

def paramfmt(params, wide=False):
    body = struct.pack('<H', len(params))
    for name, fmt, val, pst in params:
        nm = name.encode('latin1')
        body += bytes([len(nm)]) + nm + (struct.pack('<I', pst) if wide else bytes([pst])) + fmt + b'\0'
    if wide:
        return bytes([0x20]) + struct.pack('<I', len(body)) + body
    return bytes([0xEC]) + struct.pack('<H', len(body)) + body

def params_tok(params):
    return bytes([0xD7]) + b''.join(v for _, _, v, _ in params)

# helpers to build parameter descriptions: fmt = usertype(4)+type(1)+typeinfo
def p_int(name, v, out=False):
    fmt = struct.pack('<i', 0) + bytes([0x26, 4])
    val = b'\0' if v is None else bytes([4]) + struct.pack('<i', v)
    return (name, fmt, val, 1 if out else 0)

def p_varchar(name, v, out=False, maxlen=255):
    fmt = struct.pack('<i', 0) + bytes([0x27, maxlen])
    val = b'\0' if v is None else bytes([len(v)]) + v.encode('latin1')
    return (name, fmt, val, 1 if out else 0)

def dynamic(typ, status, idv, stmt=None, wide=False, include_stmtlen=True):
    idb = idv.encode('latin1')
    body = bytes([typ, status, len(idb)]) + idb
    if stmt is not None:
        sb = stmt.encode('latin1')
        body += (struct.pack('<I', len(sb)) if wide else struct.pack('<H', len(sb))) + sb
    elif include_stmtlen:
        body += (struct.pack('<I', 0) if wide else struct.pack('<H', 0))
    if wide:
        return bytes([0x62]) + struct.pack('<I', len(body)) + body
    return bytes([0xE7]) + struct.pack('<H', len(body)) + body

def dbrpc(name, has_params, options=0, wide=False):
    nb = name.encode('latin1')
    opt = options | (2 if has_params else 0)
    if wide:
        body = struct.pack('<H', len(nb)) + nb + struct.pack('<H', opt)
        return bytes([0xE8]) + struct.pack('<H', len(body)) + body
    body = bytes([len(nb)]) + nb + struct.pack('<H', opt)
    return bytes([0xE6]) + struct.pack('<H', len(body)) + body

def optioncmd(cmd, opt, arg=b''):
    body = bytes([cmd, opt, len(arg)]) + arg
    return bytes([0xA6]) + struct.pack('<H', len(body)) + body

if __name__ == '__main__':
    c = Conn()
    c.run(c.lang('select 1 as one, @@spid as spid'), 'smoke')

def lang(sql, params=None, status=None):
    txt = sql.encode('latin1')
    st = status if status is not None else (1 if params else 0)
    p = bytes([0x21]) + struct.pack('<I', len(txt) + 1) + bytes([st]) + txt
    if params:
        p += paramfmt(params) + params_tok(params)
    return p

def read_packet(self, timeout=None):
    if timeout is not None:
        rd, _, _ = select.select([self.s], [], [], timeout)
        if not rd:
            return None
    h = self.recv_exact(8)
    t, st, ln, ch, pn, win = struct.unpack('>BBHHBB', h)
    return (t, st, ln, self.recv_exact(ln - 8))
Conn.read_packet = read_packet
