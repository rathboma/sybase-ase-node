# Wire captures

Golden byte streams recorded by `tools/capture-proxy.mjs` while SAP's own
clients (and jTDS) talked to a real ASE. Format: JSON Lines, one object per
TDS packet: `{conn, dir: "c2s"|"s2c", seq, t, type, status, len, hex}`
(`hex` is the whole packet including its 8-byte header). See
`docs/TESTING.md` for how tests use them.

Inspect one with `node tools/capture-dump.mjs <file> [--grep <sql>] [--hex]`.
For an independent decode use `tools/capture-to-pcap.mjs` + tshark.

| Directory | Client | Server | Session byte order | How to regenerate |
|---|---|---|---|---|
| `isql/` | Open Client isql 16.0 SP03 (CT-Library) | ASE 16.0 SP03 PL02, iso_1 (`blieusong/ase-server`) | little | `tools/capture-reference.sh isql` |
| `jconnect/` | jConnect 16.0 SP02 PL02 (`jconn4.jar`) | same | **big** | `tools/capture-reference.sh jconnect` |
| `jtds/` | jTDS 1.3.1 | same | little | `tools/capture-reference.sh jtds` |
| `ase157/` | jConnect 16.0 SP02 PL02 | ASE 15.7 ESD#1, **utf8** server charset (`datagrip/sybase:15.7`, compose profile `ase157`) | big | `ASE_PORT=5015 ASE_PASSWORD=password tools/capture-sql.sh -o ... "<sql>"` |
| `node-spike/` | the due-diligence spike: a dependency-free Node client, since retired (its login is `node-spike` 0.1.0.0) | ASE 16.0 SP03 PL02, iso_1 | little | can't be: converted from the spike's hex dumps (see below) |
| `driver/` | this driver, recording itself (`captureTraffic()`, `sybase-ase-node/debug`) | ASE 16.0 SP03 PL02 (`-ase160`) and ASE 15.7 ESD#1 (`-ase157`) | little | by hand: they show what the server does only some of the time (see below) |

Scenarios (see `tools/jdbc-capture/Scenarios.java` for the exact SQL):
`select1`, `alltypes` (one column per ASE type, with boundary values),
`multi` (several result sets + print), `error` (missing table), `prepared`
(PreparedStatement with int/string/timestamp/decimal/null params), `dml`
(temp table, prepared insert ×3, update, select), `proc` (RPC with output
param + return status), `tx` (autocommit off → chained mode), `cancel`
(`Statement.cancel()` during `waitfor`), `lob` (text/image/unitext insert and
select), `meta` (DatabaseMetaData calls), `encrypted-password` (RSA password
encryption login).

isql has `select1`, `alltypes`, `multi`, `error`, `dml`, `tx`, `lob` and
`encrypted-password`, the same SQL as isql batches (each ends in the newline
before its `go`; `dml` and `lob` insert literals, as isql can't prepare, and
`lob` builds its unitext with `to_unichar`, as isql's charset is iso_1; `tx`
is `set chained on`, the select, `rollback`, `set chained off`). Its
sessions are narrow (ROWFMT). Regenerate some with
`tools/capture-reference.sh isql multi error dml tx`; with no scenarios the
script re-records every one, `select1` too.

One-off captures, made with `tools/capture-sql.sh` against ASE 16.0 SP03
(regenerate with the same command, adding `-o <file>`):

| File | Command (SQL abridged) | What it shows |
|---|---|---|
| `jconnect/columns.jsonl` | `tools/capture-sql.sh -j "create table #n (...27 column types...) insert ... select * from #n select name, dbid from master..sysdatabases where dbid = 1"` | ROWFMT2 for every column type, aliases (sysname, timestamp, nchar...), identity, real-table names. The `-j` output (jConnect's metadata) is in `test/unit/protocol/tokens/result-captures.test.ts` |
| `jconnect/browse-compute.jsonl` | `tools/capture-sql.sh "create table #b (id int primary key, v varchar(10) null, ts timestamp) insert ... select v, v as alias, id+1 from #b for browse select name, dbid from master..sysdatabases where dbid < 5 order by dbid compute sum(dbid), max(dbid) compute count(dbid) by dbid"` | TABNAME, COLINFO, hidden columns; ALTNAME, ALTFMT, ORDERBY, ALTROW (wide session) |
| `isql/browse.jsonl` | `tools/capture-sql.sh -c isql` with the same table and `select v, v as alias, id+1 from #b for browse` | the same in a narrow (ROWFMT) session |
| `isql/compute.jsonl` | `tools/capture-sql.sh -c isql` with the same `compute` select | the same in a narrow session |
| `jconnect/params.jsonl` | `LC_ALL=C.UTF-8 tools/capture-sql.sh -m psql -p 'tinyint:7;;smallint:-2;;int:42;;bigint:9007199254740993;;bool:true;;double:1.5;;real:1.5;;decimal:-12345.6789;;string:hello;;nstring:中é;;date:2026-10-12;;time:13:14:15;;timestamp:2026-10-12 13:14:15.123;;bytes:0102ff;;string:<300 × a>;;bytes:<300 × ab>;;null:INTEGER;;null:VARCHAR;;null:DECIMAL;;null:TIMESTAMP;;null:VARBINARY' "select ? as ti, ... ? as nb"` (a `?` per parameter) | the PARAMFMT and PARAMS jConnect sends for every type it binds, in its language fallback: INTN(1/2/4/8), BIT, FLTN(8/4), NUMN (length 54), VARCHAR 255, univarchar, DATEN, a `Time` and a `Timestamp` as BIGDATETIMEN, VARBINARY, LONGCHAR and LONGBINARY (maxlen 2³¹-1), typed NULLs. Its last request, an `sp_sql_type_name` RPC jConnect makes for its own metadata, fails (247); that's jConnect, not the server |

Converted captures (from the hex dumps written during due diligence, before
the proxy existed, so `t` is 0 throughout):

| File | What it shows |
|---|---|
| `node-spike/login-select1.jsonl` | the golden plaintext login (iso_1, packet size 2048) the login record encoder reproduces byte for byte, a `select`, and the logout |
| `node-spike/login-encrypt3.jsonl` | an ENCRYPT3 login: the key offer arriving as a 0x04 packet continued by a 0x0F one (01 §2.1); the nonce and ciphertext differ on every run |
| `node-spike/cancel-attention.jsonl` | an attention during `waitfor delay`, its `DONE(ATTN)`, then a query on the same connection |
| `isql/ctlib-plaintext-login.jsonl` | Open Client 16 `isql -Usa -Psybase`, through a logging proxy: with capability 106 the server pushes its RSA key into a plaintext login too (01 §5.4) |
| `isql/ctlib-encrypted-login.jsonl` | the same with `-X`: the ENCRYPT4 exchange (MSG 35) |

The driver's own cancels (`driver/`, M6.2): one request cancelled as soon as
it was sent, then `select 12345 as marker` and the logout. Each shows one
thing ASE does after an attention (docs/protocol/03 §8.3-8.4), which
`test/unit/cancel.test.ts` replays, checking that the driver ends up in
step and sends again what it sent then. The server does these only some of
the time, so they were recorded by cancelling in a loop, a connection per
try, until one showed (a password is in none: the logins encrypt it).

| File | Request cancelled | What it shows |
|---|---|---|
| `driver/cancel-race-ase160.jsonl` | `select 1 as one` | the race: the whole response, then `DONE(ATTN)` in a message of its own |
| `driver/cancel-rows-ase160.jsonl` | a cross join of `spt_values` | a result cut short on a token boundary, `DONE(ATTN)` at its end |
| `driver/cancel-request-discarded-ase160.jsonl` | a 3-packet `select` | 16.0 throws the next request away: the first probe gets a bare `DONE`, the second its answer (error 137) |
| `driver/cancel-language-discarded-ase157.jsonl` | the same | 15.7 cuts the request short (a lone `DONE(ATTN)` 90 ms later) and throws the next language command away |
| `driver/cancel-stray-done-ase157.jsonl` | the same | 15.7 sends a `DONE` nobody asked for after the `DONE(ATTN)`; both probes are then answered |

The driver's `executeMany()` (M9.2, 03 §2.4): `execute-many-ase160.jsonl`
and `execute-many-ase157.jsonl`, one connection each running the same 14
batches (`{ errors: 'report' }`) into `#t (id int primary key, v
varchar(20) null)` and a table `batch_trig` whose insert trigger raises
error 20001 for id 2 and rolls back for id 12: rows that all run; a
duplicate key in row 1; a conversion error in row 1 (`convert(int, ?)`); a
missing table (208) and column (207); a syntax error (102); a `select`
(16816); an `update` counting 3 and 0 rows; the trigger's `raiserror` and
its `rollback transaction`; under `set nocount on`, the missing table and
the duplicate key again; and inside `begin tran`, the duplicate key (the
transaction stays open) and the conversion error (it is rolled back).
`test/unit/session/batch.test.ts` checks the row counts and errors read
from each, and `test/unit/execute-many.test.ts` replays them.

Notes:
- Each file holds one connection (`conn: 1`) from login to logout. jConnect
  runs `sp_mda` and other bootstrap RPCs after login, so its files are
  larger. Use `--grep` to jump to the interesting part.
- Credentials in these files are the public docker test passwords only.
- `ase157/jconnect-select-utf8.jsonl` selects `char(233)`. On a utf8 server
  that's the single byte 0xE9, which isn't valid UTF-8, so jConnect shows `?`.
  That's expected and not a charset bug.
