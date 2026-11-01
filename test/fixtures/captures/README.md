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

Scenarios (see `tools/jdbc-capture/Scenarios.java` for the exact SQL):
`select1`, `alltypes` (one column per ASE type, with boundary values),
`multi` (several result sets + print), `error` (missing table), `prepared`
(PreparedStatement with int/string/timestamp/decimal/null params), `dml`
(temp table, prepared insert ×3, update, select), `proc` (RPC with output
param + return status), `tx` (autocommit off → chained mode), `cancel`
(`Statement.cancel()` during `waitfor`), `lob` (text/image/unitext insert and
select), `meta` (DatabaseMetaData calls), `encrypted-password` (RSA password
encryption login).

isql has `select1`, `multi`, `error`, `dml`, `tx` and `encrypted-password`,
the same SQL as isql batches (each ends in the newline before its `go`;
`dml` inserts literals, as isql can't prepare; `tx` is `set chained on`,
the select, `rollback`, `set chained off`). Its sessions are narrow
(ROWFMT). Regenerate some with `tools/capture-reference.sh isql multi error
dml tx`; with no scenarios the script re-records every one, `select1` too.

One-off captures, made with `tools/capture-sql.sh` against ASE 16.0 SP03
(regenerate with the same command, adding `-o <file>`):

| File | Command (SQL abridged) | What it shows |
|---|---|---|
| `jconnect/columns.jsonl` | `tools/capture-sql.sh -j "create table #n (...27 column types...) insert ... select * from #n select name, dbid from master..sysdatabases where dbid = 1"` | ROWFMT2 for every column type, aliases (sysname, timestamp, nchar...), identity, real-table names. The `-j` output (jConnect's metadata) is in `test/unit/protocol/tokens/result-captures.test.ts` |
| `jconnect/browse-compute.jsonl` | `tools/capture-sql.sh "create table #b (id int primary key, v varchar(10) null, ts timestamp) insert ... select v, v as alias, id+1 from #b for browse select name, dbid from master..sysdatabases where dbid < 5 order by dbid compute sum(dbid), max(dbid) compute count(dbid) by dbid"` | TABNAME, COLINFO, hidden columns; ALTNAME, ALTFMT, ORDERBY, ALTROW (wide session) |
| `isql/browse.jsonl` | `tools/capture-sql.sh -c isql` with the same table and `select v, v as alias, id+1 from #b for browse` | the same in a narrow (ROWFMT) session |
| `isql/compute.jsonl` | `tools/capture-sql.sh -c isql` with the same `compute` select | the same in a narrow session |

Notes:
- Each file holds one connection (`conn: 1`) from login to logout. jConnect
  runs `sp_mda` and other bootstrap RPCs after login, so its files are
  larger. Use `--grep` to jump to the interesting part.
- Credentials in these files are the public docker test passwords only.
- `ase157/jconnect-select-utf8.jsonl` selects `char(233)`. On a utf8 server
  that's the single byte 0xE9, which isn't valid UTF-8, so jConnect shows `?`.
  That's expected and not a charset bug.
