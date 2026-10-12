# What SAP's own clients put on the wire

Observed 2026-10-12 against ASE 16.0 SP03 PL02 (`blieusong/ase-server`, iso_1,
2k pages) by running `tools/jdbc-capture/Scenarios.java` and isql through
`tools/capture-proxy.mjs`. Reproduce with `tools/capture-reference.sh all`;
inspect with `tools/capture-to-pcap.mjs` + `tshark -d tcp.port==5000,tds -O tds`.

Clients observed:

| Client | Version | Notes |
|---|---|---|
| isql (Open Client / CT-Library) | 16.0 SP03 (`0x10000302`) | SAP's C client, inside the ASE container |
| jConnect (`jconn4.jar`) | 16.0 SP02 PL02 (build 27276) | SAP's JDBC driver, extracted from `datagrip/sybase:16.0` |
| jTDS | 1.3.1 | open-source JDBC driver (LGPL), Maven Central |

These observations are facts about the wire protocol, gathered by black-box
observation for interoperability. They're not derived from decompiled code.

## Login

- **Byte order is the client's choice and the server honours it.** isql and
  jTDS declare little-endian ints/floats (`lint2=3, lint4=3, lflt=10/13`,
  dates "date first" 9/17). jConnect declares big-endian (`2, 2, 4/12`, dates
  "time first" 8/16). So all integer, float, money and date values in a session
  follow the login choice, while the packet header length is always
  big-endian. **Decision:** our driver declares little-endian, and our parsers
  take a byte-order parameter so they can also read jConnect captures.
- All three send TDS version `5.0.0.0`, packet size `512` as a string, and a
  `TDS_CAPABILITY` token (0xE2) appended after the 512-byte-ish fixed login
  record in the same login message (two packets with 512-byte packets).
- isql sends charset `iso_1`. jConnect and jTDS send an empty charset, and
  the server answers with ENVCHANGE charset `iso_1` plus EED 5704 "Changed
  client character set setting to 'iso_1'".
- **isql 16 sends the password in clear text in the login record**, yet the
  server still answers with a `TDS_MSG` (0x65, msg id 35) + `TDS_PARAMFMT` +
  `TDS_PARAMS` that carry an RSA public key in PEM form ("BEGIN RSA PUBLIC
  KEY") and a 32-byte nonce, *before* the DONE/ENVCHANGE/LOGINACK of the
  successful login. The cause is that isql requests capability bit 106
  (ODCE / command encryption), and with it the server pushes key material
  into every login. Our driver doesn't request 106, but must still tolerate
  (skip) such tokens. With password encryption on, both isql (`-X`) and
  jConnect (`ENCRYPT_PASSWORD=true`) get `LOGINACK(7 = negotiate)` + `MSG`
  + key, then reply with `MSG 31` + RSA-encrypted password. jConnect does the
  same MSG 30/31 exchange against ASE 15.7. Full flow:
  `docs/protocol/01-packets-and-login.md` §7.
- Successful login response sequence (isql): `MSG, PARAMFMT, PARAMS, DONE,
  ENVCHANGE(db), EED(5701 "Changed database context to 'master'"),
  ENVCHANGE(type 4 packet size "2048"), LOGINACK, CAPABILITY, DONE`. The
  server announced 2048 even though the client asked for 512. jConnect
  additionally gets ENVCHANGE charset + EED 5704.

## Post-login session setup

- jConnect: `RPC sp_mda` (its metadata-access bootstrap, which returns a large
  rowset of query templates), then language `set quoted_identifier on set
  textsize 2147483647`, then `use @p0` with a parameter, `RPC
  sp_sql_type_name`, `RPC sp_drv_iscasesensitive`.
- jTDS: one language batch `SET TRANSACTION ISOLATION LEVEL 1 / SET CHAINED
  OFF / SET QUOTED_IDENTIFIER ON / SET TEXTSIZE 2147483647`.
- **Takeaway:** ASE's default `textsize` truncates TEXT/IMAGE (32 KB). Every
  real client sets `textsize` to 2^31-1 right after login, and so should we.
  Whether to turn `quoted_identifier` on by default is a product decision.
  Beekeeper Studio wants it on.

## Parameterised statements: what both JDBC drivers do

For `PreparedStatement` both drivers use the same two-step strategy:

1. Send `TDS_DYNAMIC` (0xE7) *prepare* with the text
   `create proc <id> as <sql with ? markers>` (ids `dyn100`, `jtds000001`).
2. If the prepare succeeds (e.g. `insert into #t values (?, ?)`), each
   execution is a `TDS_DYNAMIC` *execute* plus `PARAMFMT`/`PARAMS`. jConnect
   later sends a dynamic *deallocate*.
3. If the prepare fails, they fall back to a **language command with
   parameters**: `TDS_LANGUAGE` (0x21) with status `0x01` (params follow), the
   SQL rewritten so each `?` becomes `@p0`, `@p1`, ... (jTDS: `@P0`), followed
   by `TDS_PARAMFMT` (0xEC) + `TDS_PARAMS` (0xD7). The prepare fails whenever `?`
   appears outside a WHERE clause, an UPDATE's SET clause or a VALUES list,
   e.g. `select ? as i`, which gives server message 'The untyped variable ? is
   allowed only in a WHERE clause or the SET clause of an UPDATE statement or
   the VALUES list of an INSERT statement'.

**Decision for our driver:** `query(sql, params)` uses *language command +
params* by default, because it works for any statement and takes one round
trip. `TDS_DYNAMIC` prepare/execute is an opt-in `prepare()` API for repeated
execution.

Parameter types chosen by jConnect: `int` → INTN (0x26) len 4, `String` →
VARCHAR (0x27) maxlen 255, `Timestamp` → **BIGDATETIME (0xBB)**, `BigDecimal`
→ NUMN (0x6C) with precision/scale, `null` VARCHAR → VARCHAR with length 0.
jTDS sends `Timestamp` as DATETIMEN (0x6F) and decimals as DECN (0x6A).

## Stored procedures

`CallableStatement` → `TDS_DBRPC` (0xE6) with options `0x0002` (has params),
then `PARAMFMT` + `PARAMS`. An output parameter has PARAMFMT status `0x21`
(0x01 = return/output, 0x20 = nullable) and is sent as a NULL input value.
For `capture_p @a int, @b varchar(20) output` (`select @b = ..., select @a,
return 7`) the response was:

```
DONEINPROC(0x51, count 1)        -- select @b = ... assignment
ROWFMT2(echo int) ROW(5)
DONEINPROC(0x51, count 1) DONEINPROC(0x51, count 1)
RETURNSTATUS(7)
PARAMFMT2(1 param, status 0x01, varchar) PARAMS('out5')
DONE(0x0000, count 1)
```

Output values arrive as a `PARAMFMT2` (0x20, a wide-table capability) +
`PARAMS` pair after `RETURNSTATUS`. The request ends with a plain `DONE`, not
`DONEPROC`.

## Cancel

jConnect `Statement.cancel()` during `waitfor delay '00:00:05' select 1`:
the client sends a packet of **type 6 (ATTN), status 1 (EOM), length 8, no
payload**. Within about 6 ms the server answers with `DONE` status `0x0020`
(DONE_ATTN). The connection is then immediately reusable. It's the same
mechanism for jTDS.

## Transactions

`setAutoCommit(false)` in both drivers turns on **chained mode** (`set chained
on`, `@@tranchained = 1`) rather than issuing `begin tran`.

## Character sets

On the iso_1 server, logging in with client charset `utf8` (isql `-Jutf8`)
makes the server convert, so `char(233)` arrives as `C3 A9`. Logging in
with `sjis` or `cp850` is accepted too. **Decision:** request `utf8` by default
and fall back to the server charset if the server refuses.

## Server versions available as Docker images

| Image | ASE version | Charset | Size | Notes |
|---|---|---|---|---|
| `blieusong/ase-server:latest` | 16.0 SP03 PL02 | iso_1 | 250 MB | primary test image, boots in ~10 s |
| `datagrip/sybase:16.0` | 16.0 SP02 PL02 | iso_1 | 3.3 GB | ships jConnect, testdb `testdb`, `sa`/`myPassword` |
| `datagrip/sybase:15.7` | 15.7 ESD#1 (EBF 19805) | **utf8** | 740 MB | needs hostname `dksybase`; `sa`/`password`; compose profile `ase157` adds `ase_test`/`ase_test_pw1` and db `ase_node_test`. Boots in ~35 s |

Both images can be pulled from `mirror.gcr.io/<name>` when Docker Hub
rate-limits.

A **utf8 server** can be made from the blieusong image. This was verified
manually:

```sh
. /opt/sap/SYBASE.sh
cd $SYBASE/charsets/utf8 && charset -Usa -Psybase -SDB_TEST binary.srt utf8
isql ... <<< 'sp_configure "default character set id", 190
go
sp_configure "default sortorder id", 50, "utf8"
go
shutdown
go'
ase_start.sh DB_TEST   # server rebuilds system indexes and shuts itself down
ase_start.sh DB_TEST   # now @@client_csname = utf8 by default
```
