# Charset tables

`ase157-single-byte.json`: what ASE makes of every byte of each single-byte
client charset, recorded from ASE 15.7 ESD#1 with a **utf8** server charset
(`datagrip/sybase:15.7`, compose profile `ase157`). For each charset the
tool logs in with it as the client charset, sends each byte 0x01-0xFF as a
one-character literal (but 0x27, the quote) and reads it back as UTF-8 with
`convert(varbinary(8), '<byte>')`. Each entry is the server's characters for
that byte as hex code points (`"e9"`, or `"fffd 0"` when it made two); 0x00
and 0x27 are `null`.

The driver's single-byte codecs are these tables: `node
tools/gen-charset-tables.mjs` writes `src/charset/ase-tables.ts` from this
file, and `test/unit/charset-tables.test.ts` checks them against it
(docs/protocol/02-datatypes.md §5.4). These are facts about each charset as
ASE converts it, observed on the wire, like the captures next door.

Regenerate on a freshly started server (ASE refuses charsets with EED 2420
once its Unicode conversion cache fills up, and the tool then stops):

```sh
docker restart sybase-ase-node-ase157
ASE_PORT=5015 ASE_USER=ase_test ASE_PASSWORD=ase_test_pw1 \
  python3 tools/tdsprobe/charset_tables.py iso_1 cp437 cp850 cp852 cp855 cp857 cp858 \
  cp860 cp864 cp866 cp869 cp874 cp1250 cp1251 cp1252 cp1253 cp1254 cp1255 cp1256 \
  cp1257 cp1258 greek8 iso15 iso88592 iso88595 iso88596 iso88597 iso88598 iso88599 \
  koi8 kz1048 mac mac_cyr mac_ee mac_euro macgrk2 macturk roman8 roman9 tis620 \
  turkish8 > test/fixtures/charsets/ase157-single-byte.json
node tools/gen-charset-tables.mjs && npm run format
```
