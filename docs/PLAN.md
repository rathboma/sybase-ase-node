# Plan

The milestone plan for `sybase-ase-node`. Each milestone is roughly one PR
(large ones may be split), leaves `main` releasable, and has acceptance
criteria that can be checked mechanically. Read
[`ARCHITECTURE.md`](ARCHITECTURE.md) and [`TESTING.md`](TESTING.md) first.

## Status

| # | Milestone | Status |
|---|---|---|
| DD | Due diligence: research, spike, captures, plan | ✅ done |
| M0 | Project foundation: toolchain, CI, test harness | ⬜ todo |
| M1 | Bytes and packet framing | ⬜ todo |
| M2 | Token parser core and login | ⬜ todo |
| M3 | Language queries and core data types (public API v0) | ⬜ todo |
| M4 | Complete data types and character sets | ⬜ todo |
| M5 | Parameters and stored procedures | ⬜ todo |
| M6 | Streaming, cancellation, timeouts, robustness | ⬜ todo |
| M7 | Password encryption and TLS | ⬜ todo |
| M8 | Transactions, session state and Pool | ⬜ todo |
| M9 | Prepared statements (TDS_DYNAMIC) | ⬜ todo |
| M10 | 1.0: docs, examples, compatibility matrix, release | ⬜ todo |
| later | Bulk copy, cursors, Kerberos, HA/failover | — |

Legend: ⬜ todo · 🟨 in progress · ✅ done. Update this table and the
milestone's checkboxes in the same commit as the work.

## How to work a milestone

1. Read the milestone section below and every doc it lists under *Read
   first*.
2. Bring up the test server (`docker compose -f docker/docker-compose.yml up -d --wait`).
3. Write tests first where you can. Start with capture-replay unit tests
   (they need no server), then integration tests.
4. Implement. Keep protocol code sans-I/O (see ARCHITECTURE "Rule 1").
5. When the protocol docs turn out wrong or incomplete, fix them. When you
   confirm a **VERIFY LIVE** item, remove the marker and note the evidence.
6. All acceptance criteria green: `npm run lint && npm run typecheck && npm test && npm run test:integration`.
7. Tick the boxes, update the status table, and record any decision in the
   decision log at the bottom. Commit and push.

---

## DD: Due diligence ✅

- [x] ASE 16.0 SP03 running in Docker (`blieusong/ase-server`), compose file and test DB init
- [x] Reference implementations surveyed: SAP/go-dblib, AdoNetCore.AseClient, thda/tds, FreeTDS
- [x] Wire captures of isql, jConnect 16 and jTDS for 11 scenarios plus encrypted-password logins (`test/fixtures/captures/`)
- [x] Capture tooling: `tools/capture-proxy.mjs`, `tools/capture-to-pcap.mjs` (tshark decoding), `tools/capture-reference.sh`, `tools/jdbc-capture/Scenarios.java`
- [x] Spike: dependency-free Node login + `select` (`spike/login-spike.mjs`)
- [x] Protocol reference docs (`docs/protocol/`), research notes (`docs/research/`)
- [x] Architecture, testing strategy, this plan

---

## M0: Project foundation

**Goal:** an empty-but-real TypeScript library with a test harness, CI with
a live ASE, and helpers every later milestone uses.

Read first: `docs/research/ecosystem.md` §5 (toolchain) and §6 (licensing), `docs/TESTING.md`.

Tasks:
- [ ] `package.json`: name `sybase-ase-node`, `type: module`,
      `engines.node: ">=22.12"`, `exports` map with types, `files`, zero
      runtime deps, `sideEffects: false`
- [ ] `tsconfig.json` per ecosystem.md §5.2 (strict,
      `noUncheckedIndexedAccess`, `isolatedDeclarations`,
      `erasableSyntaxOnly`); type-check with TypeScript 7 (`npm run typecheck`)
- [ ] Build with **tsdown** to dual ESM + CJS with `.d.mts`/`.d.cts`; check the
      package with `publint` and `@arethetypeswrong/cli` (`npm run check:package`)
- [ ] **Biome 2** for lint + format (`npm run lint`, `npm run format`)
- [ ] **Vitest 5** with two projects: `unit` (`test/unit/**`, default
      `npm test`) and `integration` (`test/integration/**`,
      `npm run test:integration`, skipped when `ASE_HOST` is unset);
      `fast-check` for property tests
- [ ] `test/helpers/chunked.ts`: run a parser over input split at every byte
      boundary and in 1-byte chunks, and assert identical output
- [ ] `test/helpers/captures.ts`: load `test/fixtures/captures/<client>/<scenario>.jsonl`,
      return the per-direction packet list and reassembled messages
      (payloads concatenated until EOM)
- [ ] `test/helpers/server.ts`: integration config from env (`ASE_HOST`,
      `ASE_PORT`, `ASE_USER`, `ASE_PASSWORD`, `ASE_DATABASE`, `ASE_SA_PASSWORD`)
      with the docker defaults
- [ ] GitHub Actions: `lint + typecheck + unit + check:package` on Node 22,
      24 and 26 (Linux; unit tests also on macOS and Windows); an
      `integration` job that starts ASE (`docker compose -f
      docker/docker-compose.yml up -d --wait` with
      `ASE_IMAGE=mirror.gcr.io/blieusong/ase-server:latest`) and runs the
      integration tests. See ecosystem.md §5.6.
- [ ] `LICENSE` (Apache-2.0 proposed, D9: confirm with the owner first), `NOTICE` (attributions, see ecosystem.md §6),
      `.gitignore` (`node_modules`, `dist`, `.cache`, `coverage`), `README.md`
      (status: pre-alpha, link to PLAN)
- [ ] Move `spike/login-spike.mjs` knowledge into tests later. Keep the spike
      runnable as a reference until M3 is done, then delete `spike/`.

Acceptance:
- `npm ci && npm run lint && npm run typecheck && npm test` pass locally and in CI.
- `npm run test:integration` passes with the docker server, with one test
  that opens a TCP connection to `ASE_HOST:ASE_PORT`.
- A unit test loads every capture fixture and checks that each packet's
  header length matches its byte length and every message ends with EOM.

---

## M1: Bytes and packet framing

**Goal:** sans-I/O byte and packet primitives with exhaustive tests.

Read first: `docs/protocol/01-packets-and-login.md` (packet header, packet
types, packet size), ARCHITECTURE "Bytes" and "Framing".

Tasks:
- [ ] `src/protocol/bytes/byte-reader.ts`: chunk-list reader; `u8 i8 u16 i16
      u32 i32 u64 i64 (bigint) f32 f64 bytes(n) skip(n) available()`;
      `mark()/reset()/commit()`; byte order per instance; throws the
      `NEED_MORE_DATA` sentinel; `compact()` releases consumed chunks
- [ ] `src/protocol/bytes/byte-writer.ts`: growable, endian-aware writer
- [ ] `src/protocol/packet.ts`: packet type and status constants, header
      encode/decode
- [ ] `PacketReader`: bytes in → `{ type, payload chunks, eom }`
      (reassembles messages, validates header lengths, rejects lengths < 8
      or > negotiated max with an `EPROTOCOL` error)
- [ ] `PacketWriter`: message payload + type → packets of the negotiated size,
      EOM on the last
- [ ] `src/errors.ts`: `AseError` with `code` (see ecosystem.md §4.3 for the
      code list), `ServerError` subclass, and `isAseError()` brand check.
      Fields only, no behaviour yet.

Acceptance:
- Unit tests for every reader/writer method in both byte orders, including
  values straddling chunk boundaries (chunked helper).
- Every capture fixture's byte stream, fed in 1-byte and random chunks,
  reassembles into the same messages as the fixture loader.
- `PacketWriter` reproduces the exact packet boundaries of the jConnect
  `lob` capture's request (5000-char text param over 512-byte packets) for
  the same payload.

---

## M2: Token parser core and login

**Goal:** `connect()` logs in to ASE with a plaintext password and closes
cleanly; every token that can appear in a login response is parsed.

Read first: `docs/protocol/01-packets-and-login.md` (all),
`docs/protocol/03-commands-and-tokens.md` (token table, ENVCHANGE, EED,
DONE, MSG), `docs/research/reference-clients.md` (Login), `spike/login-spike.mjs`.

Tasks:
- [ ] Token table (`src/protocol/tokens/index.ts`): every TDS 5.0 token
      code with its length kind; skip unknown length-prefixed tokens; unknown
      non-delimited tokens → `EPROTOCOL`
- [ ] `TokenStreamParser` with mark/reset on `NEED_MORE_DATA` and the
      "wait for the full length" fast path
- [ ] Token parsers: `LOGINACK`, `ENVCHANGE`, `EED`, `ERROR`/`INFO` (legacy),
      `DONE`/`DONEPROC`/`DONEINPROC`, `CAPABILITY`, `MSG`, `PARAMFMT`,
      `PARAMFMT2`, `PARAMS` (enough types for the login key exchange:
      INT4, LONGBINARY), `CONTROL`, `RETURNSTATUS`
- [ ] `src/protocol/capabilities.ts`: named request/response capability bits
      and our default set (see protocol doc). Parse the server's set and
      expose it as `connection.serverCapabilities`.
- [ ] Login record builder (`src/protocol/login/login-record.ts`):
      byte-exact layout, little-endian session, client charset `utf8`,
      packet size proposal, app/host/program names, language, database
      (if supported by the login record; otherwise `use` after login)
- [ ] Transport (`src/transport/`): `net`/`tls` socket, connect timeout,
      error/close propagation
- [ ] Session login orchestration: send login, process response; tolerate
      the server's unsolicited RSA key `MSG`/`PARAMFMT`/`PARAMS`; detect
      failure (`LOGINACK` status, EED 4002 etc.) → `ELOGIN` error with server
      message fields; adopt the negotiated packet size and charset
- [ ] Post-login setup batch: `set textsize 2147483647` plus configurable
      `set` options (decide the defaults for `quoted_identifier`,
      `ansinull`, `chained`; record the decision)
- [ ] `connection.close()`: `TDS_LOGOUT`, await `DONE`, end socket; also
      `destroy()` for hard close
- [ ] `Connection` exposes `serverInfo` (`version` from LOGINACK, `tdsVersion`,
      `packetSize`, `charset`, `database`, `spid` if cheaply available)

Acceptance:
- Capture replay: the login responses of all `isql`, `jconnect` (big-endian)
  and `jtds` fixtures parse into the expected token sequences, at every
  chunk boundary.
- Our login message for fixed inputs (host, pid, app name, user, password)
  matches the isql/jTDS login record field by field. Differences are listed
  in a test comment and justified.
- Integration: login as `sa` and as `ase_test` (database `ase_node_test`),
  wrong password → `ELOGIN` with the server message number; connect to a
  closed port → `ECONNECT` within the connect timeout; `close()`
  sends LOGOUT and the server ends the session.

---

## M3: Language queries and core data types (public API v0)

**Goal:** `conn.query(sql)` returns typed rows for the common types, with
multiple result sets, row counts, messages and server errors.

Read first: `docs/protocol/03-commands-and-tokens.md` (LANGUAGE, ROWFMT,
ROWFMT2, ROW, DONE semantics, EED, ORDERBY), `docs/protocol/02-datatypes.md`
(type table, core types), ARCHITECTURE "Session layer" and "Public API".

Tasks:
- [ ] `TDS_LANGUAGE` request encoder
- [ ] Custom transport hook `socket: () => Promise<Duplex>` (Beekeeper SSH
      tunnels) and `database` option (`use` after login if the login
      record can't carry it)
- [ ] `ROWFMT`, `ROWFMT2` → `ColumnMetadata` (name, label, table/schema/db
      where ROWFMT2 provides them, type, length, precision, scale, nullable,
      identity, usertype, status flags); `ROW` decoding; `ORDERBY`/`ORDERBY2`
- [ ] Core value codecs (decode): INT1/2/4/8, INTN, FLT4/8, FLTN, BIT,
      CHAR/VARCHAR/LONGCHAR, BINARY/VARBINARY/LONGBINARY, DATETIME/SHORTDATE/
      DATETIMEN, NUMN/DECN, MONEY/SHORTMONEY/MONEYN, NULL handling
- [ ] Session response assembly: result sets, `rowsAffected` per DONE
      (respect `DONE_COUNT`), messages (info vs error by severity, see
      protocol doc), `RETURNSTATUS`, request end detection,
      `ENVCHANGE` database tracking (`use db`)
- [ ] Request queue: one request at a time, FIFO; requests issued during
      login wait for it
- [ ] Public API v0 (shapes from ecosystem.md §4.3): `connect(options)`,
      `conn.query(sql)` → `QueryResult` (`resultSets`, `rows`, `rowCounts`,
      `messages`, `returnStatus`), `rowMode: 'object' | 'array'`,
      `ColumnMetadata`, `conn.on('message')`, `conn.close()`/`destroy()`.
      Server error → reject with `ServerError` (all fields, messages, partial
      results) only after draining to the final DONE.
- [ ] Debug hook (`config.debug`) emitting packet/token/state events
- [ ] Delete `spike/` once its scenarios are covered by tests

Acceptance:
- Capture replay: `select1`, `multi`, `error`, `dml` and `tx` responses
  from all three clients decode to the values the JDBC harness printed.
- Integration: one test per core type selecting literals and `null`;
  multi-statement batch with `print` and `raiserror` (severity 10 and 16)
  between selects; `use` updates `conn.database`; a 10k-row select; error in
  the middle of a batch (results before it are kept on the error).

---

## M4: Complete data types and character sets

**Goal:** every ASE 16 datatype decodes losslessly; text is right in
every supported charset.

Read first: `docs/protocol/02-datatypes.md` (all),
`docs/research/reference-clients.md` (Character sets, utf8 server recipe).

Tasks:
- [ ] Remaining types: UINT2/4/8, UINTN, INT8, DATE/TIME/DATEN/TIMEN,
      BIGDATETIME/BIGTIME (µs), unichar/univarchar (UTF-16 via usertype),
      TEXT/IMAGE/UNITEXT (text pointer + timestamp), XML, timestamp
      (varbinary(8) usertype 80), sysname/longsysname, LONGCHAR > 255,
      SENSITIVITY/BOUNDARY (decode as strings), and BLOB (0x24) if the
      server can emit it without locator capabilities
- [ ] Type-mapping options: `bigint: 'bigint'|'string'|'number'`,
      `decimal: 'string'|'number'`, `dateStrings`, `useUTC`
- [ ] Charset handling: request `utf8`; on refusal fall back to the server
      charset; built-in codecs for utf8/iso_1/ascii_8; `codec` option and
      lazy optional `iconv-lite` for the rest (D13, `ECHARSET` if missing).
      Beware: Node's `TextDecoder('windows-1252')` maps 0x80 wrongly (see
      ecosystem.md §5.7).
- [ ] Derived Docker image `docker/utf8/` (utf8 default charset, recipe in
      reference-clients.md) and a CI matrix entry
- [ ] Differential "oracle" mode for `tools/jdbc-capture` (JSON output) and an
      opt-in test that compares our results with jConnect's for a corpus of
      queries (`RUN_DIFFERENTIAL=1`)

Acceptance:
- Capture replay: `alltypes` and `lob` from all three clients decode to the
  expected values (expected JSON next to fixtures).
- Integration: for every type in `systypes` (ASE 16), a table round-trip
  (insert literals → select) at min/max/null/empty/boundary values (dates
  0001-01-01 and 9999-12-31, datetime 1753-01-01, money extremes,
  numeric(38,*) extremes, 16 KB text, 1 MB image, non-BMP characters in
  unitext/univarchar).
- Integration on the utf8 server: non-Latin text in varchar round-trips.
- On the iso_1 server with client charset utf8: `é` round-trips, and a
  character not representable in iso_1 yields the server's documented
  conversion behaviour (assert and document it).

---

## M5: Parameters and stored procedures

**Goal:** safe parameterised queries and RPC calls with output params.

Read first: `docs/protocol/03-commands-and-tokens.md` (LANGUAGE with params,
DBRPC/DBRPC2, PARAMFMT/PARAMFMT2/PARAMS, RETURNSTATUS, output params),
`docs/protocol/02-datatypes.md` (encoding), `docs/research/reference-clients.md`
(parameterised statements, stored procedures).

Tasks:
- [ ] `src/sql/placeholders.ts`: rewrite `?` (positional) and `:name`/`@name`
      (named; decide the syntax, see open questions) to `@p0...`, skipping
      string literals, quoted identifiers, `--` and `/* */` comments, and
      bracketed identifiers. Property-based tests.
- [ ] Parameter encoders for every type; JS→TDS type inference (number →
      INTN or FLTN, bigint → INT8, string → VARCHAR or LONGCHAR by length (and
      UNIVARCHAR when the server charset can't represent it?), Buffer →
      VARBINARY/LONGBINARY, boolean → BIT, Date → BIGDATETIME (as jConnect
      does), null → typed NULL); explicit types via `sql.Int`,
      `sql.NVarChar(n)`, `sql.Decimal(p,s)`, `sql.DateTime`...
- [ ] Language + params request (`TDS_LANGUAGE` status 0x01 + `PARAMFMT`
      (`PARAMFMT2` when needed) + `PARAMS`)
- [ ] `conn.callProcedure(procName, params)`: `TDS_DBRPC` (or `DBRPC2` for long
      names), input and output params (`sql.Output(type)`), `returnStatus`,
      `output` values, result sets
- [ ] Max params check (server limit) and clear errors for unsupported JS
      values

Acceptance:
- Unit: encoder output for the `prepared` and `proc` scenarios matches
  jConnect's/jTDS's request bytes (allowing for byte order and for our
  documented choice of types).
- Integration: round-trip every type as a parameter (`select @p0`), and
  through `insert ... values (?)` then select; injection attempts are
  inert; procedure with input, output and return status; procedure name
  longer than 30 characters; 1000 parameters.

---

## M6: Streaming, cancellation, timeouts, robustness

**Goal:** large results with bounded memory; cancel and timeouts that
leave the connection usable; no hangs on any failure.

Read first: `docs/protocol/03-commands-and-tokens.md` (cancel/attention),
`docs/protocol/01-packets-and-login.md` (attention packet),
`docs/research/reference-clients.md` (Cancel).

Tasks:
- [ ] `conn.execute(sql, params)` → `Execution`: an async iterable of
      `ResultEvent`s (columns/row/done/message/returnStatus/outputParams),
      plus `rows()`, `collect()` and `cancel()`. Pause the socket above
      `highWaterMark` buffered rows, and cancel (ATTN) when the consumer
      breaks out of the loop. Reimplement `query()` as `execute().collect()`.
- [ ] `cancel()` and `AbortSignal` support on every request: send ATTN, drain
      to `DONE`+`DONE_ATTN`, reject with `ECANCEL`; handle a
      cancel racing natural completion
- [ ] `timeoutMs` per request and `requestTimeoutMs` default (cancel on
      expiry), `cancelTimeoutMs` (destroy the socket if the ATTN ack never
      comes), `connectTimeoutMs`, `keepAlive`, `ping()`
- [ ] Socket errors and server disconnects mid-response: reject the in-flight
      and queued requests, connection → `closed`
- [ ] Fuzz tests: corrupted/truncated fixtures → `EPROTOCOL`, never a
      hang (each fuzz case has a timeout)
- [ ] Benchmarks (`bench/`): rows/sec decoding a 1M-row result, compared
      with jConnect on the same machine (record numbers in `docs/`)

Acceptance:
- Integration: cancel `waitfor delay '00:01:00'` within 1 s and run another
  query on the same connection; cancel mid-stream of a 1M-row result;
  timeout fires; streaming 1M rows keeps RSS growth below ~50 MB; killing
  the server session (`kill <spid>` from another connection) rejects the
  in-flight request with `ESOCKET`/`ECLOSED`.

---

## M7: Password encryption and TLS

**Goal:** connect to servers that require password encryption and/or TLS.

Read first: `docs/protocol/01-packets-and-login.md` (authentication, TLS),
`spike/login-spike.mjs --encrypt`, the `encrypted-password` captures.

Tasks:
- [ ] Encrypted-password login (RSA, negotiated via `TDS_MSG` +
      PARAMFMT/PARAMS; the variants the protocol doc describes, using
      `node:crypto`). Option `passwordEncryption: 'auto' | 'require' |
      'disable'`, with `auto` encrypting when the server offers a key.
- [ ] TLS: `tls: true | tls.ConnectionOptions` passed straight to
      `tls.connect` (TLS from the first byte), error code `ETLS`
- [ ] Test infra: a serial integration test that turns on
      `net password encryption reqd` and restores it; derived Docker image
      `docker/tls/` with a self-signed cert and an `ssl` listener (spike
      first: the developer edition may or may not allow SSL without a
      license option; record the result)

Acceptance:
- Unit: encryption flow replays against the `isql/encrypted-password` and
  `jconnect/encrypted-password` captures (with the RNG stubbed where
  needed).
- Integration: login succeeds with `net password encryption reqd = 1`, and
  plaintext login is refused with a clear error in that mode; TLS login and
  query against the TLS image (if feasible) with CA validation on.

---

## M8: Transactions, session state and Pool

**Goal:** first-class transactions and a production-ready pool.

Read first: `docs/protocol/03-commands-and-tokens.md` (transactions, chained
mode, OPTIONCMD, DONE_INXACT), `docs/research/ecosystem.md` (API shape,
consumer needs).

Tasks:
- [ ] `conn.beginTransaction()/commit()/rollback()`, `conn.transaction(fn)`
      helper, savepoints (`save tran`), isolation level option; track
      `inTransaction` from `DONE_INXACT`
- [ ] Chained-mode support (`set chained on`) as a connection option,
      documented as the JDBC-autocommit-off equivalent
- [ ] `createPool(options)` per ecosystem.md §4.3: min/max, acquire, idle and
      max-lifetime timeouts, `validate: 'onAcquire'`, FIFO waiters,
      `pool.query/execute/withConnection/transaction`, `stats`, `end()`,
      `AsyncDisposable`
- [ ] Reset on release: roll back open transactions, restore the database,
      reapply session options. TDS 5.0 has no reset-connection flag like
      MS-SQL's, so this is SQL-level: decide and document.

Acceptance:
- Integration: commit/rollback visibility from a second connection;
  nested `begin tran` semantics; error inside `transaction(fn)` rolls back;
  pool under 50 concurrent requests with max 5 connections; a connection
  released mid-transaction is rolled back before reuse.

---

## M9: Prepared statements (TDS_DYNAMIC)

**Goal:** `conn.prepare(sql)` for repeated execution, matching jConnect's
wire behaviour.

Read first: `docs/protocol/03-commands-and-tokens.md` (Dynamic SQL),
`docs/research/reference-clients.md` (Parameterised statements), the
`dml` captures.

Tasks:
- [ ] `TDS_DYNAMIC`/`TDS_DYNAMIC2` prepare (`create proc <id> as ...`),
      execute with params (omitting PARAMFMT on re-execute when the server
      allows it), deallocate; statement id generation; describe in/out if
      supported
- [ ] `PreparedStatement` API: `query(params)`, `execute(params)`, `close()`; auto-deallocate
      on connection close; fall back to language+params when prepare fails
      (as jConnect does) or surface the error (decide)
- [ ] Benchmark prepared vs language+params for a 10k-row insert loop

Acceptance:
- Unit: our dynamic prepare/execute/deallocate bytes match the jConnect/jTDS
  `dml` captures (modulo ids and byte order).
- Integration: prepared insert executed 1000 times; statement reuse across
  different param values; prepare error surfaces cleanly.

---

## M10: 1.0 release

Tasks:
- [ ] README with quick start, API reference (TypeDoc), examples (including
      Beekeeper-style catalog queries: databases, tables, columns, indexes,
      procedures via `sp_*` / system tables)
- [ ] Compatibility matrix run: ASE 16.0 SP03 (iso_1, utf8), 16.0 SP02, 15.7;
      publish results in the README
- [ ] Release workflow (npm provenance), CHANGELOG, semver policy, `0.x` →
      `1.0.0`

---

## Later (post-1.0, not planned in detail)

- Bulk copy (`insert bulk`, packet type 0x07), the fast path for imports
- Server-side cursors (`TDS_CURDECLARE`...), only if needed beyond streaming
- Kerberos / LDAP / SSO auth
- HA failover / login redirection (Cluster Edition), `TDS_EVENTNOTICE`
- LOB locators (ASE 16 locators, `TDS_BLOB` streaming)

---

## Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Undocumented or misdocumented protocol details | wrong values, hangs | captures from SAP clients as ground truth; VERIFY LIVE discipline; tshark as independent decoder |
| Password-encryption variants differ by server version/config | can't log in to some servers | spike proved one variant on 16.0 SP03; capture jConnect against other versions (SP02 image, 15.7) in M7 |
| The `blieusong/ase-server` image disappears from Docker Hub | no CI server | `mirror.gcr.io` copy; `datagrip/sybase` images as fallback; the blieusong Dockerfile can rebuild from SAP's (free, registration-required) developer edition installer. Don't re-host SAP binaries ourselves. |
| Docker Hub rate limits in CI | flaky CI | `ASE_IMAGE` override to `mirror.gcr.io`, retry pull |
| Charset conversion edge cases on old servers | mojibake | utf8-by-default with explicit fallback; tests on iso_1 and utf8 servers |
| Decoding performance in JS | slow large reads | sans-I/O hot path with no per-value closures; benchmark in M6 |
| Licensing contamination | legal | clean-room rules in CLAUDE.md; only Apache/BSD sources may inform structure; no decompilation |
| Spec document is "Sybase Confidential" | legal | never committed; refer by name only; protocol docs are written from implementations and observation |

## Open questions

Record answers in the decision log when resolved.

1. Named parameter syntax for `query()`: `@name` (native ASE, natural for
   users, but ambiguous with local variables in batches) vs `:name`. *Lean:*
   support `?` positional plus `@name` when params is an object, documenting
   that `declare @x` in the same batch conflicts. (M5)
2. Default `quoted_identifier` on/off after login (jConnect/jTDS turn it on).
   (M2)
3. Date handling default: `Date` as UTC vs local vs strings (Beekeeper wants
   strings, so `types.dateTime: 'string'` must be first-class). (M4)
4. Does ASE developer edition allow SSL listeners without a license key? (M7)
5. Should `execute()` offer `errors: 'report'` so GUIs keep later result sets
   after an earlier statement fails? (M6)

## Decision log

| # | Decision | Why | Where |
|---|---|---|---|
| D1 | Sans-I/O protocol core | capture replay, exhaustive chunk tests, fuzzing | ARCHITECTURE |
| D2 | Session byte order little-endian | client-chosen and honoured by the server; matches isql/jTDS on x86 | reference-clients.md |
| D3 | Client charset `utf8` by default | server converts (verified on iso_1); Node handles UTF-8 natively | reference-clients.md |
| D4 | `query(sql, params)` = LANGUAGE + params, not DYNAMIC | works for `?` anywhere; jConnect/jTDS fall back to it | reference-clients.md |
| D5 | One request per connection, FIFO queue; concurrency via Pool | TDS dialog is half-duplex | ARCHITECTURE |
| D6 | Exact numerics as strings, bigint as `bigint` by default | lossless by default | ARCHITECTURE |
| D7 | Zero runtime dependencies | Electron/embedded consumers, supply chain | ARCHITECTURE |
| D8 | `set textsize 2147483647` after login | the default textsize (32 KB) truncates LOBs; every SAP client does it | reference-clients.md |
| D9 | Apache-2.0 license, NOTICE file (**proposed; the owner confirms before M0 adds LICENSE**) | permissive; allows porting from go-dblib/AdoNetCore with attribution | ecosystem.md §6 |
| D10 | Node >=22.12, TypeScript 7 (typecheck), tsdown (dual ESM/CJS), Vitest 5, Biome 2 | current tooling; Beekeeper's Electron 44 runs Node 24; Beekeeper's Jest needs CJS | ecosystem.md §5 |
| D11 | API per ecosystem.md §4.3: buffered `query()`, streaming `execute()`, `callProcedure()`, `AseError` with `code` | GUI and library consumers; no callbacks | ecosystem.md §4 |
| D12 | `query()` rejects with `ServerError` (partial results + messages attached) after draining to the final DONE | the connection stays usable; matches mssql | ecosystem.md §4.3 |
| D13 | Legacy charsets beyond utf8/iso_1/ascii go through a `codec` hook, with `iconv-lite` as an optional peer | zero deps for the common case | ecosystem.md §5.7 |
