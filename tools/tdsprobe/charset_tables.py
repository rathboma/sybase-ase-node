#!/usr/bin/env python3
"""ASE's own table for single-byte client charsets, byte by byte.

For each charset: log in with it as the client charset and have a utf8
server convert every byte (as a one-character literal) to UTF-8, which
`convert(varbinary, ...)` hands back unconverted. Prints JSON:
{"server": @@version, "charsets": {name: [256 code point strings]}}, each
entry the server's characters for that byte as hex code points ("e9",
"fffd 0" when it made two). Bytes 0x00 and 0x27 (the quote) can't be sent
in a literal: they are null.

Run it against the ASE 15.7 utf8 server, on a fresh start: ASE refuses a
charset with EED 2420 once its Unicode conversion cache is full, and this
fails then.

  ASE_PORT=5015 ASE_USER=ase_test ASE_PASSWORD=ase_test_pw1 \\
    python3 tools/tdsprobe/charset_tables.py cp850 cp1252 ... > tables.json
"""
import json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tdsprobe as t


def rows(conn, sql):
    toks = conn.run(t.lang(sql), None)
    errors = [d for k, d in toks if k == 'EED' and 'class=1' in d and 'class=10' not in d]
    if errors:
        raise SystemExit('%s: %s' % (sql[:40], errors))
    return [eval(d) for k, d in toks if k == 'ROW']


def table(name):
    conn = t.Conn(charset=name, verbose=False)
    changes = [c for k, d in conn.login_tokens if k == 'ENVCHANGE' for c in eval(d) if c[0] == 3]
    if not changes or changes[-1][1] != name:
        raise SystemExit('the server refused %s: %s' % (name, changes))
    (server_cs,) = rows(conn, 'select @@client_csname')[0]
    if server_cs != name:
        raise SystemExit('the session charset is %s, not %s' % (server_cs, name))
    out = [None] * 256
    sendable = [b for b in range(1, 256) if b != 0x27]
    for i in range(0, len(sendable), 32):
        part = sendable[i:i + 32]
        sql = 'select ' + ', '.join("convert(varbinary(8), '%s')" % chr(b) for b in part)
        (values,) = rows(conn, sql)
        for b, v in zip(part, values):
            out[b] = ' '.join('%x' % ord(c) for c in bytes.fromhex(v).decode('utf8'))
    conn.s.close()
    return out


def main():
    conn = t.Conn(charset='utf8', verbose=False)
    (version,) = rows(conn, 'select @@version')[0]
    (server_cs,) = rows(conn, "select cs.name from master..syscharsets cs, master..sysconfigures c "
                               "where c.name = 'default character set id' and cs.id = c.value "
                               "and cs.type between 1000 and 1999")[0]
    conn.s.close()
    if server_cs != 'utf8':
        raise SystemExit('needs a utf8 server, not %s' % server_cs)
    tables = [(n, table(n)) for n in sys.argv[1:]]
    # One line per charset.
    print('{"server": %s, "charsets": {\n%s\n}}' % (json.dumps(version), ',\n'.join(
        '%s: %s' % (json.dumps(n), json.dumps(tbl, separators=(',', ':'))) for n, tbl in tables)))


main()
