# Plan

The milestone plan for `sybase-ase-node`. Each milestone is a set of
PR-sized GitHub issues, leaves the default branch releasable, and has
acceptance criteria that can be checked mechanically. Read
[`ARCHITECTURE.md`](ARCHITECTURE.md) and [`TESTING.md`](TESTING.md) first,
and [`../CLAUDE.md`](../CLAUDE.md) for the tools.

## Status

| # | Milestone | Status | Issues |
|---|---|---|---|
| DD | Due diligence: research, spike, captures, tools, plan | ✅ done | |
| M0 | Project foundation: toolchain, CI, test harness | ✅ done | #1 (#2-#5) |
| M1 | Bytes and packet framing | ✅ done | #6 (#7-#8) |
| M2 | Token parser core and login (plaintext + encrypted password) | ✅ done | #9 (#10-#14) |
| M3 | Language queries and core data types (public API v0) | ✅ done | #15 (#16-#19) |
| M4 | Complete data types and character sets | ✅ done | #20 (#21-#24) |
| M5 | Parameters and stored procedures | ✅ done | #25 (#26-#29) |
| M6 | Streaming, cancellation, timeouts, robustness | ✅ done | #30 (#31-#34) |
| M7 | TLS | ✅ done | #35 (#36-#37) |
| M8 | Transactions, session state and Pool | ✅ done | #38 (#39-#40) |
| M9 | Prepared statements (TDS_DYNAMIC) and batched execution | 🟨 in progress (M9.1 prepared statements, `executeMany` done) | #41 (#42-#43) |
| M10 | 1.0: docs, examples, compatibility matrix, release | 🟨 in progress | #44 (#45-#47) |
| Review | Driver review (Dec 2026): bugs, architecture, redundant code | 🟨 in progress (#89, #88, #93, #92, #91, #94, #100, #101, #90, #118, #97, #98, #99, #106, #107, #103, #104, #108, #109, #105, #110, #95 done; bug hunt #138 and protocol review #139 done; code-smell review: parameter encoders #146, pool execute() #147, session channel and turn #150, small cleanups #152, validation and state #154 done) | #87 (#88-#110), #138, #139, #146, #147, #150, #152, #154 |
| later | Bulk copy, cursors, LOB locators, Kerberos, HA/failover | — | #48 |

Each milestone has a tracking issue on GitHub (rathboma/sybase-ase-node) with
one sub-issue per PR-sized task. **The issues are the unit of work**: each
one is self-contained (docs to read, tasks, acceptance criteria, gotchas,
"Blocked by"). This file keeps the big picture, decisions and risks. #26
(placeholder rewriting) and #36 (TLS test infra) have no driver
dependencies and can be picked up early. #5 (license) is decided: Apache-2.0.

Legend: ⬜ todo · 🟨 in progress · ✅ done. Update this table and the
milestone's checkboxes in the same commit as the work.

## How to work an issue

1. Pick the lowest-numbered open issue whose "Blocked by" issues are closed.
   Read it, its milestone section below, and every doc it lists under *Read
   first*. The protocol docs are long; read the sections named.
2. Bring up the test server: `tools/ase.sh up` (or `tools/dev-setup.sh` on a
   fresh machine).
3. Before implementing an encoding, look at what jConnect does:
   `tools/capture-sql.sh [-m psql -p ...] "<sql>"`.
4. Write tests first where you can. Start with capture-replay unit tests
   (they need no server), then integration tests.
5. Implement. Keep protocol code sans-I/O (see ARCHITECTURE "Rule 1").
6. When the protocol docs turn out wrong or incomplete, fix them. When you
   confirm a **VERIFY LIVE** item, remove the marker and note the evidence.
7. All acceptance criteria green: `npm run lint && npm run typecheck && npm test && npm run test:integration`.
8. Tick the matching boxes below and update the status table. Record any
   decision in the decision log. Reference the issue in the PR (`Closes #N`).

---

## DD: Due diligence ✅

- [x] ASE 16.0 SP03 (iso_1) in Docker (`blieusong/ase-server`), compose file, test DB/login init; optional ASE 15.7 (utf8) compose profile
- [x] Reference implementations surveyed: SAP/go-dblib, AdoNetCore.AseClient, thda/tds, FreeTDS, plus the TDS 5.0 spec (facts only)
- [x] Wire captures of isql, jConnect 16 and jTDS for 11 scenarios, plus encrypted-password logins and ASE 15.7 captures (`test/fixtures/captures/`)
- [x] Tools: `tools/ase.sh`, `tools/dev-setup.sh`, `tools/capture-sql.sh`, `tools/capture-dump.mjs`, `tools/capture-proxy.mjs`, `tools/capture-to-pcap.mjs`, `tools/capture-reference.sh`, `tools/jdbc-capture/`, `tools/tdsprobe/`
- [x] Spike: dependency-free Node login (plaintext and RSA-encrypted), `select`, cancel and logout (retired in M3.4; its captures are `test/fixtures/captures/node-spike/`)
- [x] Protocol reference docs: `docs/protocol/01-packets-and-login.md`, `02-datatypes.md`, `03-commands-and-tokens.md`, mostly verified live
- [x] Canonical capability set reconciled and verified live (01 §5.4)
- [x] Research notes: `docs/research/reference-clients.md`, `docs/research/ecosystem.md`
- [x] Architecture, testing strategy, this plan

---

## M0: Project foundation ✅

**Goal:** an empty-but-real TypeScript library with a test harness, CI with
a live ASE, and helpers every later milestone uses.

Read first: `docs/research/ecosystem.md` §5 (toolchain) and §6 (licensing),
`docs/TESTING.md`, `test/fixtures/captures/README.md`.

Tasks:
- [x] `package.json`: name `sybase-ase-node`, `type: module`,
      `engines.node: ">=22.12"`, `exports` map with types, `files: ["dist"]`,
      zero runtime deps, `sideEffects: false`
- [x] `tsconfig.json` per ecosystem.md §5.2 (strict,
      `noUncheckedIndexedAccess`, `isolatedDeclarations`,
      `erasableSyntaxOnly`); type-check with TypeScript 7 (`npm run typecheck`)
- [x] Build with **tsdown** to dual ESM + CJS with `.d.mts`/`.d.cts`; check the
      package with `publint` and `@arethetypeswrong/cli` (`npm run check:package`)
- [x] **Biome 2** for lint + format (`npm run lint`, `npm run format`)
- [x] **Vitest 5** with two projects: `unit` (`test/unit/**`, default
      `npm test`) and `integration` (`test/integration/**`,
      `npm run test:integration`, skipped when `ASE_HOST` is unset);
      `fast-check` for property tests
- [x] `test/helpers/chunked.ts`: run a parser over input split at every byte
      boundary and in 1-byte chunks, and assert identical output
- [x] `test/helpers/captures.ts`: load `test/fixtures/captures/<dir>/<name>.jsonl`,
      return the per-direction packet list and reassembled messages
      (payloads concatenated until EOM, regardless of packet type; see M2
      notes), plus the session byte order from login payload byte 124
- [x] `test/helpers/server.ts`: integration config from env (`ASE_HOST`,
      `ASE_PORT`, `ASE_USER`, `ASE_PASSWORD`, `ASE_DATABASE`, `ASE_SA_PASSWORD`)
      with the docker defaults
- [x] GitHub Actions (`.github/workflows/ci.yml`): `lint + typecheck +
      unit + check:package` on Node 22, 24 and 26 (Linux; unit tests also on
      macOS and Windows); an `integration` job matrix over **ASE 16.0**
      (`docker compose -f docker/docker-compose.yml up -d --wait`, Node 22
      and 24) and **ASE 15.7 utf8** (`--profile ase157 up -d --wait ase157`,
      `ASE_PORT=5015`, Node 24), with images from `mirror.gcr.io` to avoid
      Docker Hub limits. See ecosystem.md §5.6 and TESTING.md "CI".
- [x] `LICENSE` (Apache-2.0, confirmed by the owner, D9),
      `NOTICE` (attributions, see ecosystem.md §6), `README.md` status update
- [x] Keep the spike runnable as a reference until M3 is done, then delete
      it, keeping the captures tests use (M3.4: converted to JSONL in
      `test/fixtures/captures/node-spike/` and `isql/ctlib-*.jsonl`)

Acceptance:
- `npm ci && npm run lint && npm run typecheck && npm test` pass locally and in CI.
- `npm run test:integration` passes against both docker servers, with one
  test that opens a TCP connection to `ASE_HOST:ASE_PORT`.
- A unit test loads every capture fixture and checks that each packet's
  header length matches its byte length and every message ends with EOM.

---

## M1: Bytes and packet framing ✅

**Goal:** sans-I/O byte and packet primitives with exhaustive tests.

Read first: `docs/protocol/01-packets-and-login.md` §1-3 (transport, packet
header, packet types and status bits, packet size), ARCHITECTURE "Bytes" and
"Framing".

Tasks:
- [x] `src/protocol/bytes/byte-reader.ts`: chunk-list reader; `u8 i8 u16 i16
      u32 i32 u64 i64 (bigint) f32 f64 bytes(n) view(n) skip(n) available()`;
      `mark()/reset()/commit()`; byte order per instance; throws the
      `NEED_MORE_DATA` sentinel; `compact()` releases consumed chunks;
      big-endian `u16be()` (packet length) and `bigUintBE(n)` (NUMERIC
      magnitude)
- [x] `src/protocol/bytes/byte-writer.ts`: growable, endian-aware writer with
      the same methods, plus `zeros(n)`, `setU16`/`setU32` (patch a length
      written earlier) and `toBuffer()`
- [x] `src/protocol/packet.ts`: packet type and status constants, header
      encode/decode (length always big-endian)
- [x] `PacketReader` (`src/protocol/packet-reader.ts`): bytes in → packets
      out as they complete, each with its message's first type and EOM, so
      the token parser can stream a large response (D18). Message
      boundaries come **only from the EOM bit**: the server changed packet
      type mid-message during login negotiation (01 §2.1). Validate header
      lengths (`EPROTOCOL` for < 8 or > `maxPacketSize`); SEAL, ENCRYPT and
      SYMENCRYPT status bits are `EPROTOCOL` too; `end()` reports a stream
      cut inside a packet or a message.
- [x] `PacketWriter` (`src/protocol/packet-writer.ts`): message payload +
      type → packets of the current send size, EOM on the last packet
      **even when it is exactly full** (go-dblib gets this wrong, 01 §2.3).
      The send size is 512 until login completes. Never exceed the
      negotiated size: the server drops the connection (01 §3). A
      header-only `attention()` packet; the transport (M2.4) writes it
      through the same serialized write queue (01 §11).
- [x] `src/errors.ts`: `AseError` with `code` (see ecosystem.md §4.3 for the
      code list), `ServerError` subclass, and `isAseError()` brand check
      (`instanceof` uses the brand too, so both work across ESM/CJS
      copies). Fields only, no behaviour yet.

Acceptance:
- Unit tests for every reader/writer method in both byte orders, including
  values straddling chunk boundaries (chunked helper).
- Every capture fixture's byte stream, fed in 1-byte and random chunks,
  reassembles into the same messages as the fixture loader.
- `PacketWriter` reproduces the exact packet boundaries of the jConnect
  `lob` capture's request (5000-char text param over the negotiated
  2048-byte packets) and of the logins (512-byte packets) for the same
  payload.

---

## M2: Token parser core and login (plaintext + encrypted password)

**Goal:** `connect()` logs in to ASE with an RSA-encrypted (default) or
plaintext password and closes cleanly; every token that can appear in a
login response is parsed.

Read first: `docs/protocol/01-packets-and-login.md` (all; §5.4 canonical
capability set, §6 login response, §7 authentication, §11 recommended
design), `docs/protocol/03-commands-and-tokens.md` §1 (token length classes,
master table), §5.5 (DONE), §6 (EED), §7.1 (ENVCHANGE),
`docs/research/reference-clients.md` (Login), the golden login in
`test/fixtures/captures/node-spike/login-select1.jsonl`.

Tasks:
- [x] Token length classes from the token byte (03 §1.2), implemented once
      and used for parsing **and** skipping unknown tokens; unknown tokens in
      the no-length class (0xC0-0xDF) → `EPROTOCOL` (no way to resync)
      (`src/protocol/tokens/index.ts`)
- [x] `TokenStreamParser` with mark/reset on `NEED_MORE_DATA` and the
      "wait for the full declared length" fast path; always advance by the
      declared length even if the decoder read fewer bytes (03 §1.2)
      (`src/protocol/tokens/token-stream-parser.ts`, D19)
- [x] Token parsers: `LOGINACK`, `ENVCHANGE`, `EED`, `ERROR`/`INFO` (legacy),
      `DONE`/`DONEPROC`/`DONEINPROC`, `CAPABILITY`, `MSG`, `PARAMFMT`,
      `PARAMFMT2`, `PARAMS` (enough types for the key exchange: INT4,
      LONGBINARY), `CONTROL`, `RETURNSTATUS` (`src/protocol/tokens/<name>.ts`,
      registered in `decoders.ts`; type info for every datatype in
      `src/types/datatypes.ts`, values so far in `src/types/values.ts`, D20)
- [x] `src/protocol/capabilities.ts`: named request/response capability bits;
      the **canonical set** from 01 §5.4 as the default; parse the server's
      echo (`capabilitiesFromToken`). Never request bit 82 (SINT1), 39, 44,
      81, 89, 96, 97 or 106; never set response bit 2.
- [x] Login record builder (`src/protocol/login/login-record.ts`): byte-exact
      568-byte layout (01 §4), little-endian session (lint2=3, lint4=1,
      lflt=10, ldate=9, lflt4=13, ldate4=17), client charset `utf8`,
      notify-on-change bits on, packet size proposal `"512"` (the server
      picks; asking above its max fails the login), app/host/program names,
      language (D21). The login is sent in 512-byte packets.
- [x] Transport (`src/transport/`): `net` socket (TLS lands in M7), connect
      timeout, error/close propagation, custom `socket` hook (D23)
- [x] Session login orchestration (01 §6-7): success is
      `LOGINACK status & 0x7F == 5`. An error-severity EED during login does
      not by itself mean failure. On status 6 → `ELOGIN` with the server
      message fields. On status 7 (negotiate) hand over to the
      password-encryption exchange (`src/session/login.ts`,
      `src/session/session.ts`)
- [x] **Encrypted password (ENCRYPT3)** per 01 §7.2: RSA-OAEP(SHA-1) of
      `nonce ‖ password` with the server's PKCS#1 key via `node:crypto`, plus
      the remote-password message. Do not request bit 106 (that selects
      ENCRYPT4/ODCE); a server that offers ENCRYPT4 anyway gets the random
      session key it wants too. Option `passwordEncryption: 'require' |
      'prefer' | 'disable'` (default `'require'` since Dec 2026, `'auto'` before; it encrypts whenever the
      server allows it) (`src/protocol/login/password-encryption.ts`,
      `Session.login`, D15). The password is sent in the client charset (D24)
- [x] Adopt the negotiated packet size (ENVCHANGE 4) and charset (ENVCHANGE 3)
      (utf8 and iso_1 for now, `src/charset/`; the rest is M4.3)
- [x] Post-login setup batch: `set textsize 2147483647` plus configurable
      `set` options (decide the defaults for `quoted_identifier`,
      `ansinull`, `chained`; record the decision). Use SQL, not OPTIONCMD
      (go-dblib's OPTIONCMD numbering is wrong, 03 §7.2). (D22)
- [x] `connection.close()`: `TDS_LOGOUT`, await `DONE`, end socket; also
      `destroy()` for hard close
- [x] `Connection` exposes `serverInfo` (`version` from LOGINACK, `tdsVersion`,
      `packetSize`, `charset`, `database`, `spid`) and the server's
      capability echo as `serverCapabilities` (`src/connection.ts`; the spid
      is the login DONE's count, D23)

Acceptance:
- Capture replay: the login responses of all `isql`, `jconnect` (big-endian)
  and `jtds` fixtures (including `encrypted-password`) parse into the
  expected token sequences, at every chunk boundary.
- Our login record for fixed inputs matches `node-spike/login-select1.jsonl`
  byte for byte, and the isql/jTDS login records field by field. Differences
  are listed in a test comment and justified.
- Integration: login as `sa` and as `ase_test` (database `ase_node_test`),
  with encryption and without; wrong password → `ELOGIN` with the server
  message number; a serial test sets `net password encryption reqd = 1`,
  checks that encrypted login works and plaintext fails (error 1640), then
  restores 0; connect to a closed port → `ECONNECT` within the connect
  timeout; `close()` sends LOGOUT and the server ends the session; the same
  suite passes against the ASE 15.7 server.

---

## M3: Language queries and core data types (public API v0)

**Goal:** `conn.query(sql)` returns typed rows for the common types, with
multiple result sets, row counts, messages and server errors.

Read first: `docs/protocol/03-commands-and-tokens.md` §1.4, §2, §5, §6;
`docs/protocol/02-datatypes.md` §0, §2, §3.1-3.10; ARCHITECTURE "Session
layer" and "Public API"; ecosystem.md §3.3 (consumer needs).

Tasks:
- [x] `TDS_LANGUAGE` request encoder (`src/protocol/requests/language.ts`,
      done in M2.4 for the setup batch; matches every capture byte for byte)
- [x] `database` option (`use` after login; done in M2.4, D22)
- [x] `ROWFMT`, `ROWFMT2` → `ColumnMetadata` (label, name, catalog/schema/table
      where ROWFMT2 provides them, type, length, precision, scale, nullable,
      identity, usertype, status flags); `ROW` decoding; `ORDERBY`/`ORDERBY2`;
      `TABNAME`/`COLINFO` (browse mode) parsed or skipped (M3.1: decoders in
      `src/protocol/tokens/{rowfmt,row,orderby,browse,altfmt}.ts`, ROW/KEY and
      COMPUTE's ALTNAME/ALTFMT/ALTROW too; value framing for every datatype
      in `src/types/values.ts`; `columnMetadata()` in
      `src/types/column-metadata.ts`, D25)
- [x] Core value codecs (decode), keyed on the **type token** with usertype
      only as a hint (02 §0.2): INT1/2/4/8, INTN, FLT4/8, FLTN, BIT,
      CHAR/VARCHAR and **LONGCHAR** (with client charset utf8 every
      char/varchar column arrives as LONGCHAR, 02 §0.10),
      BINARY/VARBINARY/LONGBINARY, DATETIME/SHORTDATE/DATETIMEN (ms =
      floor(ticks·10/3)), NUMN/DECN (big-endian magnitude), MONEY/SHORTMONEY/
      MONEYN (high half first). A zero length means NULL. (M3.2: one
      module per family in `src/types/{integer,float,money,datetime,numeric,decimal}.ts`,
      wired into `readValue` in `src/types/values.ts`; defaults per 02 §4,
      type options are M4.2)
- [x] Session response assembly: result sets; row counts **only** from DONE
      tokens with `DONE_COUNT` (the count is garbage otherwise); messages
      (info vs error by severity, 03 §6.3); `RETURNSTATUS`; end of request =
      EOM consumed with a final `DONE` **or** `DONEPROC` without `MORE`
      (never assume which, 03 §5.6); `ENVCHANGE` database tracking;
      `inTransaction` from `DONE_INXACT` (TranState values per 03 §5.5)
      (M3.3: `ResponseBuilder` in `src/session/response.ts`, fed token by
      token as packets arrive; D27)
- [x] Request queue: one request at a time, FIFO; requests issued during
      login wait for it (the session's `serialize()`, since M2.4)
- [x] Public API v0 (shapes from ecosystem.md §4.3): `connect(options)`,
      `conn.query(sql)` → `QueryResult` (`resultSets`, `rows`, `rowCounts`,
      `messages`, `returnStatus`), `rowMode: 'object' | 'array'`,
      `ColumnMetadata`, `conn.on('message')`, `conn.close()`/`destroy()`.
      Server error → reject with `ServerError` (all fields, messages, partial
      results) only after draining to the final DONE. (M3.3: types in
      `src/result.ts`, `ServerError.partial`, `conn.inTransaction`;
      replay tests in `test/unit/query.test.ts` over every client's
      `select1`/`multi`/`error`/`dml`/`tx`, isql's recorded for it by
      `tools/capture-reference.sh isql`; live ones in
      `test/integration/query.test.ts`)
- [x] Debug hook (`config.debug`) emitting packet/token/state events, and a
      helper that writes capture-proxy-compatible JSONL (M3.4: events in
      `src/diagnostics.ts`, packets from the transport with the header as
      received, tokens and states from the session; `captureTraffic()` in
      `sybase-ase-node/debug`, `src/debug.ts`; queries traced on the
      `sybase-ase-node:query` diagnostics_channel tracing channel; D31)
- [x] Delete the spike once its scenarios are covered by tests (M3.4: its
      captures are JSONL fixtures, `node-spike/` and `isql/ctlib-*`)

Acceptance:
- Capture replay: `select1`, `multi`, `error`, `dml` and `tx` responses
  from all three clients decode to the values the JDBC harness printed
  (`tools/capture-sql.sh -j` gives jConnect's values as JSON).
- Integration: one test per core type selecting literals and `null`;
  multi-statement batch with `print` and `raiserror` (severity 10 and 16)
  between selects; `use` updates `conn.database`; a 10k-row select; error in
  the middle of a batch (results before it are kept on the error); `''`
  comes back as `' '` (documented ASE behaviour). `raiserror` is always
  severity 16 in ASE (LIVE, 03 §6.3), so severity 10 comes from `print`.

Known gaps after M3.3, each for a later milestone:
- A `ServerMessage` leaves out the EED's `tranState`, and its extra data
  (the index, table and column of a 2601 or 233) is dropped. M5.4 tells it
  apart from output parameters (`ResponseBuilder`) but still drops it;
  attaching it to the message is left for a later milestone.
- When the server drops the connection mid-response (a fatal error, severity
  20 and up), the request rejects with `ECLOSED` and the messages read so
  far are lost: M6.
- `'message'` fires only for the driver's own requests after connect (the
  logout, which ASE answers without one); the setup batch's and `init`'s
  messages go nowhere: M6 (`execute()` message events) or M8 (session
  state requests).
- COMPUTE rows (ALTROW) are decoded but left out of `QueryResult`: M4.
  Since done: result sets of their own (D27).

---

## M4: Complete data types and character sets ✅

**Goal:** every ASE 16 datatype decodes losslessly; text is right in
every supported charset.

Read first: `docs/protocol/02-datatypes.md` (all, especially §3.7-3.15, §4,
§5, §6, §8 open items), `docs/research/ecosystem.md` §5.7.

Tasks:
- [x] Remaining types: UINT2/4/8, UINTN, INT8, DATE/TIME/DATEN/TIMEN,
      BIGDATETIME/BIGTIME (µs since 0000-01-01 / since midnight),
      unichar/univarchar (LONGBINARY usertype 34/35, UTF-16 in session byte
      order, surrogate pairs; never size buffers from maxlen), TEXT/IMAGE/
      UNITEXT (text pointer + timestamp), XML, timestamp (varbinary(8)
      usertype 80), sysname/longsysname, SENSITIVITY/BOUNDARY, TDS_BLOB (0x24)
      as far as the server sends it without locators (M4.1: unsigned and
      SINT1 in `src/types/integer.ts`, the date/time types in
      `datetime.ts`, character data in `character.ts` with UTF-16 in
      `src/charset/utf16.ts`, BLOB in `lob.ts`; mapping in D32. Golden
      vectors in `test/unit/types/values.test.ts`; `alltypes` and `lob`
      replayed from all three clients, isql's recorded for it)
- [x] Tests asserting the **wire type** for each SQL type under the canonical
      capability set, so capability regressions (silent downgrades, 02 §6)
      are caught (M4.1: `test/integration/datatypes.test.ts`, NOT NULL and
      nullable columns of every systypes type, plus locator variables, on
      16.0 and 15.7, with round trips at the boundary values)
- [x] Type-mapping options: `types.bigint: 'bigint'|'string'|'number'`,
      `types.decimal: 'string'|'number'`, `types.dateTime: 'date'|'string'`,
      `types.timeZone: 'utc'|'local'` (M4.2: `src/types/type-options.ts`, on
      the connection and per request; dates default to strings, D29; D33.
      Every option over the golden vectors in
      `test/unit/types/values.test.ts`, live in
      `test/integration/type-options.test.ts`)
- [x] Charset handling: request `utf8`; on refusal fall back to the server
      charset; built-in codecs for utf8/iso_1/ascii_8; `codec` option and
      lazy optional `iconv-lite` for the rest (D13, `ECHARSET` if missing).
      Beware Node's `TextDecoder('windows-1252')` (ecosystem.md §5.7) and
      iconv-lite's `greek8`/`turkish8` mappings (02 §5.4). (M4.3: the
      `charset` and `codec` options, `src/charset/`, `src/session/charsets.ts`
      and `iconv-lite.ts`; D34. Every single-byte charset is built in from
      ASE's own tables, recorded on the wire, as vendor tables differ in
      places where ASE then stores the wrong character silently; iconv-lite
      only for the multi-byte ones. `test/unit/charset-tables.test.ts`, live
      in `test/integration/charset.test.ts`)
- [x] utf8-server coverage via the ASE 15.7 compose profile. Optionally add a
      derived ASE 16 utf8 image (recipe in reference-clients.md). (CI runs
      the integration suite on 15.7 utf8; M4.3's charset tests assert what
      differs there, CJK and emoji in varchar. No derived 16.0 image.)
- [x] Differential test runner: compare our decoded values with jConnect's
      (`tools/capture-sql.sh -j` / `Scenarios.java` JSON mode) for a corpus of
      queries, opt-in via `RUN_DIFFERENTIAL=1` (M4.4: `test/differential/`,
      `npm run test:differential`; jConnect runs the whole corpus in one JVM,
      `Scenarios.java`'s `corpus` mode; the normalisation table with every
      intentional difference is `normalise.ts`, which leaves the driver's
      values exact; each case lists the server errors it expects, so none
      can agree by failing alike; nightly in
      `.github/workflows/differential.yml`; D35. Every case agrees on ASE
      16.0, with no unexplained difference)

Acceptance:
- Capture replay: `alltypes` and `lob` from all three clients decode to the
  expected values (expected JSON next to the fixtures).
- Golden vectors from 02 Appendix A decode correctly in both byte orders.
- Integration: for every type in `systypes` (ASE 16), a table round-trip
  (insert literals → select) at min/max/null/boundary values (dates
  0001-01-01 and 9999-12-31, datetime 1753-01-01, all 300 datetime tick
  values, money extremes, numeric(38,*) extremes, 16 KB text, 1 MB image,
  non-BMP characters in unitext/univarchar).
- Integration on the utf8 server (15.7): non-Latin text in varchar
  round-trips.
- On the iso_1 server with client charset utf8: `é` round-trips. A string
  the server charset can't represent behaves as documented (02 §5.3), and
  the test asserts it.

---

## M5: Parameters and stored procedures ✅

**Goal:** safe parameterised queries and RPC calls with output params.

Read first: `docs/protocol/03-commands-and-tokens.md` §2.2, §3, §4.6;
`docs/protocol/02-datatypes.md` §3.16 (parameter encoding recipe), §5.3,
§0.11-0.15; `docs/research/reference-clients.md` (parameterised statements,
stored procedures).

Tasks:
- [x] `src/sql/placeholders.ts`: rewrite `?` (positional) and named params to
      `@p1...@pN` (or `@p0...`; every parameter sent must be **named and
      referenced** in the SQL or the server rejects the batch, 03 §2.2),
      skipping string literals, quoted identifiers, `--` and `/* */`
      comments, and bracketed identifiers. Property-based tests. (M5.1:
      `bindParameters()` and `scanSql()`, plus the `sql` tag in
      `src/sql/statement.ts`; D36. `@p1` first; `:name` for object params;
      a value the SQL doesn't use is `EPARAM` both ways; at most 65 535
      parameters. Lexical rules checked live, 03 §2.2. Internal until M5.3
      wires them into `query()` and exports `sql` and `Params`.
      `test/unit/sql/`)
- [x] Parameter encoders for every type (02 §3.16). JS→TDS inference:
      number → INTN or FLTN; bigint → INT8; string → VARCHAR/LONGCHAR, but
      as **LONGBINARY usertype 35 (UTF-16)** when the server charset can't
      represent it (otherwise error 2402 aborts the batch); Buffer →
      VARBINARY/LONGBINARY; boolean → BIT; Date → BIGDATETIME (as jConnect
      does); null → typed NULL. Explicit types via `sql.Int`,
      `sql.UniVarChar(n)`, `sql.Decimal(p,s)`, `sql.DateTime`... Never emit
      SINT1 (use INTN(2)). Normalise smalldatetime values client-side (the
      server doesn't validate them). (M5.2: `encodeParam()` in
      `src/types/param-encoder.ts`, the `sql.*` descriptors and
      `{ type, value }` in `src/types/param-types.ts`, `encodeParamFormat()`
      and `encodeParamTokens()` in `src/protocol/tokens/`; D37. An untyped NULL
      is VARBINARY, as VARCHAR NULL can't go into numeric columns (257,
      LIVE); dates and money round as ASE rounds (LIVE); PARAMFMT unless
      its length overflows. Golden vectors in both byte orders and
      jConnect's/jTDS's requests byte for byte in
      `test/unit/types/param-encoder.test.ts` and
      `test/unit/protocol/params.test.ts`, `jconnect/params` recorded for
      it. Every type round-tripped live on 16.0 and 15.7, LE and BE, utf8,
      iso_1 and cp850 sessions, from a scratch script; the integration
      tests come with `query()` in M5.3. Internal until M5.3 exports `sql`.
      M5.3 gives the encoder the server charset, says whether WIDETABLE was
      granted, and should check the other capabilities the types need
      (INT8 51, unsigned 61-64, BIGDATETIME 93/94, BLOB 55/57/84))
- [x] Large parameters: LONGCHAR/LONGBINARY are silently truncated at 16 384
      bytes, so larger values go as `TDS_BLOB` (0x24) with the chunk rules
      of 02 §3.13 (high bit on every data chunk, terminating `00000000`)
      (M5.2: the encoder does, as jConnect switches at exactly 16 384; 1 MB
      round-tripped live. M5.3: through `query()`, either side of the cap
      and at 1 MB, into text/unitext/image columns too; the cap is 16 384
      on 2 KiB and 8 KiB pages and 2 048/4 096-byte packets, 02 §8 item 4)
- [x] Language + params request (`TDS_LANGUAGE` status 0x01 + `PARAMFMT2` (or
      `PARAMFMT`) + `PARAMS`) (M5.3: `query(sql | Statement, params,
      options)` in `src/connection.ts`; the session builds the message when
      the request runs (`RequestEncoder.sql()` in `src/session/encode.ts`, `encodeLanguageWithParams()` in
      `src/protocol/requests/language.ts`), in the charset of that moment,
      with the server's charset and granted capabilities for the encoder; a
      type the server didn't grant is `EPARAM` (D38). `sql` is exported as
      the tag holding the `sql.*` types. `test/unit/query.test.ts`,
      `test/unit/protocol/requests.test.ts`,
      `test/integration/params.test.ts`)
- [x] `conn.callProcedure(procName, params)`: `TDS_DBRPC` (or `DBRPC2` for
      long names), input and output params (`sql.Output(type)`),
      `returnStatus`, `outputParams` (PARAMFMT2/PARAMS after RETURNSTATUS;
      RETURNVALUE if WIDETABLE wasn't granted), result sets. The response ends
      with `DONE`, not `DONEPROC`. (M5.4: `callProcedure(name, params,
      { recompile, rowMode, types })` in `src/connection.ts`, an array for
      positional parameters or an object for named ones, `sql.Output(type,
      value?)`; `encodeRpc()` in `src/protocol/requests/rpc.ts`, the
      RETURNVALUE decoder, `ResponseBuilder.outputParams`, the keying in
      `src/session/procedure.ts`; D39. Found live: outputs come back in
      declaration order, a declared size bounds them, a BLOB parameter
      needs its LOB usertype in a call (19/20/36; with 0, 15.7 drops the
      connection), a bit is never NULL; the review found that 16.0 misreads
      a named numeric parameter of another size than the procedure's, so a
      numeric must give its precision in a call (03 §3.2-3.3, L17).
      `test/unit/procedure.test.ts`, `test/unit/session/procedure.test.ts`,
      `test/integration/procedures.test.ts`)
- [x] Clear `EPARAM` errors for unsupported JS values and over-limit counts
      (M5.2: every value the encoder can't send, naming the parameter and
      the type; more than 65 535 parameters, or a format too long without
      PARAMFMT2. M5.3: in `query()`, before anything is sent, naming the
      parameter by its `?` (`?2`) or `:name`; and a type the server didn't
      grant)

Acceptance:
- Unit: encoder output for the `prepared` and `proc` scenarios matches
  jConnect's/jTDS's request bytes (allowing for byte order and for our
  documented choice of types).
- Integration: round-trip every type as a parameter (`select @p1`), and
  through `insert ... values (?)` then select; injection attempts are
  inert; non-Latin strings on the iso_1 server; a 1 MB text parameter;
  procedure with input, output and return status; procedure name longer
  than 30 characters; 1000 parameters.

---

## M6: Streaming, cancellation, timeouts, robustness

**Goal:** large results with bounded memory; cancel and timeouts that
leave the connection usable; no hangs on any failure.

Read first: `docs/protocol/03-commands-and-tokens.md` §8 (cancel), §0.8
(streaming); `docs/protocol/01-packets-and-login.md` §10 (attention);
`docs/research/ecosystem.md` §2.3-2.4 (tedious lessons).

Tasks:
- [x] `conn.execute(sql, params)` → `Execution`: an async iterable of
      `ResultEvent`s (columns/row/done/message/returnStatus; no
      outputParams, see D40), plus `rows()`, `collect()` and `cancel()`.
      Pause the socket above `highWaterMark` buffered events, and cancel
      when the consumer breaks out of the loop (with an attention since
      M6.2, D41; M6.1 read the rest of the response and dropped it).
      `query()` and `callProcedure()` are `collect()`ed executions; D40.
- [x] `cancel()` and `AbortSignal` on every request (03 §8.2): send the
      header-only ATTN packet (type 6, status 0x05; jConnect's 0x01 also
      works), never between the packets of a request being written; discard
      tokens until a DONE* with `DONE_ATTN` (or a packet with ATTNACK);
      reject with `ECANCEL`. An ATTN sent after the response completed still
      gets its own ack message, which must be consumed. (M6.2:
      `execution.cancel()`, leaving a loop, `conn.cancel()` and
      `RequestOptions.signal` all end in `ExecutionStream.abort()`; the
      session's `interrupt()` and `cancelStep()` in
      `src/session/session.ts`, `Transport.attention()`; D41. **Found
      live, on 16.0 and 15.7: the acknowledgement doesn't leave the
      connection in step.** ASE sometimes sends one more DONE, or throws
      the next request away and answers it with a bare DONE, in 2-10 % of
      cancels. So after every acknowledgement the session sends probes
      whose answer names them until one is answered (03 §8.4). An
      attention that arrives while the server still reads a request cuts
      it short, and none of it runs. `test/unit/cancel.test.ts`, the
      clients' cancel captures and the driver's own
      (`test/fixtures/captures/driver/`) replayed there,
      `test/integration/cancel.test.ts`)
- [x] `timeoutMs` per request and `requestTimeoutMs` default (cancel on
      expiry), `cancelTimeoutMs` (destroy the socket if the ack never comes),
      `connectTimeoutMs`, `keepAlive`, `ping()` (M6.2: `ETIMEOUT`, counted
      from the send; no request timeout by default; `cancelTimeoutMs` 5 s
      covers the acknowledgement and the probes, then `ECANCEL_TIMEOUT`;
      `keepAlive` on by default, 30 s idle; `ping()` is an OPTIONCMD LIST,
      which runs no SQL (03 §7.2); `connectTimeoutMs` and the connect's
      `signal` were M2.4's, D23. D41)
- [x] Socket errors and server disconnects mid-response: reject the in-flight
      and queued requests, connection → `closed` (M6.3, D42: the request in
      flight fails with why, `close` is emitted once with it, and every
      queued or later request fails with `ECLOSED`, that error its cause.
      **Found live:** `kill <spid>` closes the connection with a FIN and no
      message, mid-packet when the server is sending, which read as
      `EPROTOCOL`; a stream that ends inside a packet or a message is now
      `ECLOSED` (01 §9). Bytes with no request in flight are `EPROTOCOL`
      before they can be read as the next answer. From the review: under
      `noexec` the charset check after SQL naming `char_convert` gets no
      row, which was `EPROTOCOL`; it now keeps the charset (02 §5.1).
      `test/unit/connection-failures.test.ts`,
      `test/integration/connection-failures.test.ts`: a kill during a
      `waitfor` and during a streamed result, a FIN and a reset through a
      proxy)
- [x] Fuzz tests: corrupted/truncated fixtures → `EPROTOCOL`, never a
      hang (each fuzz case has a timeout) (M6.3, `test/unit/fuzz/`: every
      capture through `PacketReader` and `TokenStreamParser`, and corrupted
      responses through a connection, cancels included; the vm watchdog
      stops a synchronous loop; fixed seed in `npm test`, `FUZZ_RUNS` for
      the long mode. 144 000 parser cases and 30 000 session cases found
      no parser bug; the review showed the session fuzz let a hang pass
      as a hang-up, and the stray bytes it had met, now fixed; TESTING §1)
- [x] Benchmarks (`bench/`): rows/sec decoding a 1M-row result, compared
      with jConnect on the same machine (record numbers in `docs/`)
      (M6.4: `npm run bench`, results in `docs/benchmarks.md`. The parser
      alone over a recorded response, the whole driver over it through the
      `socket` hook, then live, and jConnect live. The profile's hot spots
      were per-value `Map` lookups, datetime string building and numeric
      magnitudes built as bigints a byte at a time; fixed, the parser went
      from 1.05 M to 1.48 M rows/s and the live read (object rows) from
      650 k to 720-790 k, where jConnect reads 860-970 k; the rest is in
      the session layer, one event per row)

Acceptance:
- Integration: cancel `waitfor delay '00:01:00'` within 1 s and run another
  query on the same connection; cancel mid-stream of a large result; cancel
  racing completion; timeout fires; streaming 1M rows keeps RSS growth
  below ~50 MB; killing the server session (`kill <spid>` from another
  connection) rejects the in-flight request with `ESOCKET`/`ECLOSED`.
- Unit: replay of `jconnect/cancel` and `node-spike/cancel-attention`.

Left after M6.3:
- Now and then ASE acknowledges a `waitfor` cancelled as it starts only
  when the `waitfor` ends (about 1 in 200, 03 §8.3); sending the attention
  again doesn't hurry it. A `waitfor` longer than `cancelTimeoutMs` then
  costs the connection (`ECANCEL_TIMEOUT`).
- `execute()` and `ping()` aren't traced on the query channel; a cancelled
  `query()` ends its trace with the `ECANCEL` error.
- The driver's own requests (the setup batch, `print` of `@@client_csname`
  after `set char_convert`) have no timeout of their own and can't be
  cancelled; `connectTimeoutMs` covers the first, the logout has its own
  2 s.
- A link that dies without a FIN or a reset is noticed only by TCP
  keepalive (on by default, D41) or a request's timeout. Stopping the
  container mid-query (the optional acceptance item) isn't scripted: what
  the client sees of it, a FIN or a reset, is (the proxy tests).
- `ECLOSED` means both "sent, outcome unknown" (the request in flight)
  and "never sent" (one queued: the message says "the connection is
  closed", the cause what closed it). Only the message tells them apart;
  M8's pool and `transaction()` will want a field to check before retrying
  (an `insert` killed after it committed must not run twice).

---

## M7: TLS ✅

**Goal:** connect to ASE servers that only accept TLS.

Read first: `docs/protocol/01-packets-and-login.md` §8 (TLS starts at the
first byte; no pre-login; §8.2 is what M7.1 found the driver must do).

Tasks:
- [x] Spike first: can the developer-edition container serve an `ssl`
      listener (certificate in `$SYBASE/$SYBASE_ASE/certificates`, `sp_configure
      'enable ssl'`, interfaces/`sp_listener` with the `ssl` filter, restart)?
      Record the result in 01 §8. (M7.1: not the 16.0 SP03 image, which is
      Express Edition and lacks the SSL license; yes for the ASE 15.7
      Developer Edition image, TLS 1.0 only. D43)
- [x] `tls: true | tls.ConnectionOptions` passed to `tls.connect`;
      error code `ETLS`; `servername` defaults to `host`. M7.1 found that
      the driver must also (01 §8.2): OR `SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS`
      into the caller's `secureOptions`; write each TDS packet as a TLS
      record of its own (requests of several packets hang otherwise); turn
      Nagle off on the TLS socket; and offer a way to verify the certificate
      against the server name, which ASE requires as its CN. TLS 1.0 servers
      also need `minVersion: 'TLSv1'` and `SECLEVEL=0` ciphers from the
      caller: say so in the error when the handshake fails on the version.
      (M7.2: `src/transport/tls.ts`; the server name is `tls.servername`,
      which the error for a certificate that doesn't name the host
      suggests; `test/integration/tls.test.ts`. D44)
- [x] If the spike succeeds: derived image `docker/tls/` with a generated CA +
      server cert, compose profile, CI job. If not: document that TLS is
      tested only against a TLS-terminating proxy (e.g. an `stunnel` sidecar
      in front of the plain server), and add that sidecar to compose.
      (M7.1: the 15.7 service's entrypoint adds the listener, port 5443,
      profile `tls`; committed certificates; the 15.7 CI job sets
      `ASE_TLS_PORT`; `test/integration/tls-endpoint.test.ts`)

Acceptance:
- Integration (against whichever TLS setup the spike enabled): login and
  query with CA validation on; a wrong CA → `ETLS`; plaintext to a TLS port
  fails fast with a clear error.

---

## M8: Transactions, session state and Pool ✅

**Goal:** first-class transactions and a production-ready pool.

Read first: `docs/protocol/03-commands-and-tokens.md` §5.5 (TranState),
§7.2 (OPTIONCMD), §11.4 (transactions, chained mode); `docs/research/ecosystem.md`
§3.3 and §4.3 (consumer needs, pool API).

Tasks:
- [x] `conn.beginTransaction()/commit()/rollback()`, `conn.transaction(fn)`
      helper, savepoints (`save tran`, `rollback({ savepoint })`), isolation
      level option (per transaction, put back after it; and
      `session.isolationLevel` for the session); track `inTransaction` from
      `DONE_INXACT` (`src/session/transaction.ts`, `src/connection.ts`, D45)
- [x] Chained-mode support (`session.chained`, `set chained on`, since M2),
      documented as the JDBC-autocommit-off equivalent (jConnect and jTDS
      both use it); the helpers treat a transaction chained mode opened as
      any open transaction (D45)
- [x] `createPool(options)` per ecosystem.md §4.3: min/max, acquire, idle and
      max-lifetime timeouts, `validate: 'onAcquire'`, FIFO waiters,
      `pool.query/execute/callProcedure/withConnection/transaction`,
      `stats`, `end()`, `AsyncDisposable` (`src/pool.ts`, D46)
- [x] Reset on release: roll back open transactions, put the isolation level
      and the database back; TDS 5.0 has no reset-connection flag like
      MS-SQL's, so this is SQL-level, and only what the driver can know
      changed: temp tables and `set` options changed by the user are
      documented as not reset, and `onRelease` takes a function for more
      (D46)

Acceptance:
- Integration: commit/rollback visibility from a second connection;
  nested `begin tran` semantics; error inside `transaction(fn)` rolls back;
  a statement-aborting error inside a transaction leaves the transaction
  open (TranState 4) and the API reflects it; pool under 50 concurrent
  requests with max 5 connections; a connection released mid-transaction
  is rolled back before reuse.
  (`test/integration/transactions.test.ts`, `test/integration/pool.test.ts`
  on both servers; the pool's state machine in `test/unit/pool.test.ts`.)

Notes and leftovers:
- Nothing in M8 retries a request (neither the pool nor `transaction()`),
  so M6.3's open point stands: `ECLOSED` doesn't say by a field whether a
  request was sent. Add one before anything retries.
- The messages of the transaction statements and of the pool's reset are
  dropped (`commit` and `rollback` give none in practice; the reset's `use`
  gives 5701).
- `transaction()` can't keep other callers off its connection: what they
  run meanwhile runs in the transaction (documented; a pool's
  `transaction()` has a connection of its own).
- The pool doesn't follow a `set transaction isolation level` or `set
  chained` sent as SQL: it puts back only what the driver set itself.
- For M9: a prepared statement must hold its `Connection` and reach the
  session through `live()`, so a released pooled handle stops it, as it
  stops `transaction()` (D45); and the pool's reset (`resetSession`, one
  language batch today) must grow a step that deallocates the statements
  a holder left, which a language batch can't carry (DYNAMIC tokens).
- `transaction()`'s statements aren't traced on the query channel.

---

## M9: Prepared statements (TDS_DYNAMIC) and batched execution

**Goal:** `conn.prepare(sql)` for repeated execution, matching jConnect's
wire behaviour, and fast multi-row execution.

Read first: `docs/protocol/03-commands-and-tokens.md` §4 (all, especially
§4.3 server-side rules), §2 (batched language params, status 0x05, §2.4);
`docs/research/reference-clients.md` (parameterised statements); the
`dml` captures.

Tasks:
- [x] `TDS_DYNAMIC2` (fall back to `TDS_DYNAMIC`) prepare, **always** in the
      form `create proc <id> as <sql>` (a bare prepare executes immediately,
      and a bare prepare containing `?` crashed the server task, 03 §4.3);
      execute with params; deallocate; statement-id generation within the
      server's limits (`src/protocol/requests/dynamic.ts`,
      `src/session/session.ts`; D48)
- [x] `PreparedStatement` API: `query(params)`, `execute(params)`, `close()`;
      auto-deallocate on connection close. ASE only allows `?` in WHERE,
      UPDATE SET and INSERT VALUES, so decide whether a failed prepare falls
      back to language+params (as jConnect does) or surfaces the error, and
      record the decision. (`src/prepared.ts`, `src/sql/prepared.ts`: it
      surfaces the error, D48; the pool deallocates on release.)
- [x] `conn.executeMany(sql, rows)`: batched parameter sets in one request
      (language status 0x05, 03 §0.8/§2.4; D47), the cheap alternative to bulk copy.
      One PARAMFMT describes every row, but M5.2's encoder picks each
      value's format by its value (INTN(4) or (8), VARCHAR, LONGCHAR or
      BLOB, NUMN's precision): rows need a format wide enough for all of
      them, and their data encoded to it, never one row's data under
      another's format, which desyncs PARAMS silently
- [ ] Benchmark prepared vs language+params vs `executeMany` for 10k inserts
      (`npm run bench:inserts`, docs/benchmarks.md "Inserts": the loop and
      `executeMany` done; add the prepared case with M9.1)

Acceptance:
- Unit: our dynamic prepare/execute/deallocate bytes match the jConnect/jTDS
  `dml` captures (modulo ids and byte order).
- Integration: prepared insert executed 1000 times; statement reuse across
  different param values; a prepare error surfaces cleanly; `executeMany`
  inserts 10k rows and reports per-row counts.
  (M9.1: `test/unit/protocol/dynamic.test.ts` rebuilds every DYNAMIC request
  in the captures byte for byte, `test/unit/prepared.test.ts` replays the
  `dml` captures, `test/integration/prepared.test.ts` on both servers,
  cancels included.)

Notes and leftovers (M9.1):
- Values are encoded by inference, as for `query()` and as jConnect does,
  not coerced to the types the prepare returned (`ps.parameters`): a
  string for a number column is 257 as in a procedure call. Coercing
  would let `'1.5'` reach a numeric; left for when someone needs it.
- `pool.prepare()` doesn't exist: a statement belongs to one connection,
  so prepare on an `acquire()`d one.
- A deallocation cut short (a timeout, a cancel) leaves the id with the
  session: `ps.close()` again retries it, and the pool's reset
  deallocates it. The background DEALLOC after a prepare cut short has
  no handle to retry with: if it too is cut short (a `conn.cancel()`
  landing on it), the statement lasts until the connection closes or a
  pool releases it.
- Cancels of DYNAMIC executions: a one-off soak of 1 000 timeouts per
  server (16.0 and 15.7), each followed by a prepared and a language
  request, found none out of step (03 §8.4); the integration test keeps
  40 per server.

---

## M10: 1.0 release

Tasks:
- [x] README with quick start, API reference (TypeDoc), examples (including
      Beekeeper-style catalog queries: databases, tables, columns, indexes,
      procedures via `sp_*` / system tables), and the ASE gotchas from
      ecosystem.md §3.5 (`;` is not a separator, `TOP`/`rows limit`
      pagination, `''` → `' '`) (#45, D49). `examples/*.mjs` run in the
      integration tests (`test/integration/examples.test.ts`); the API
      reference builds warning-free in CI and publishes to GitHub Pages
      from main (`.github/workflows/pages.yml`); `CHANGELOG.md` started
- [ ] Compatibility matrix run: ASE 16.0 SP03 (iso_1), 16.0 SP02
      (`datagrip/sybase:16.0`), 15.7 (utf8); publish the results in the README
- [x] Release workflow (#47): `.github/workflows/release.yml` on a `v*` tag
      checks the tag matches `package.json` and is on main, runs
      `check:package` (no tests: they run before a release), then `npm publish` (`next` dist-tag
      for prereleases) through npm trusted publishing (an `NPM_TOKEN` secret
      is only a fallback). Provenance only once the repo is public (npm refuses it
      from a private one). `tools/check-pack.mjs` (in `check:package`)
      checks the tarball and loads it via `import` and `require` from a
      scratch install; NOTICE and CHANGELOG now ship
- [ ] Semver policy in the README, `0.x` → `1.0.0` on npm

---

## Later (post-1.0, not planned in detail)

- Bulk copy (`insert bulk`, packet type 0x07), estimated at 2-4 weeks (03 §10)
- Server-side cursors (`TDS_CURDECLARE`...), only if needed beyond streaming (03 §9)
- LOB locators (`set send_locator on`, BLOB types 6/7/8, capability 101)
- Kerberos/GSSAPI and SSO auth (LDAP and PAM already work: server-side, 01 §7.5); ODCE (ENCRYPT4 + command encryption)
- HA failover / login redirection (Cluster Edition), `TDS_EVENTNOTICE`

---

## Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Undocumented or misdocumented protocol details | wrong values, hangs | captures from SAP clients as ground truth; VERIFY LIVE discipline; tshark and `capture-dump` as independent decoders |
| Capability bits silently change wire types (bigint → NUMN, unitext → IMAGE, strings truncated to 255...) | wrong or lossy values | one canonical capability set (01 §5.4, verified live); M4 tests assert the wire type for every SQL type |
| Cancelling DML inside a transaction can make ASE roll the whole transaction back, saying so only in the DONE's TranState (03 §8.1) | work the caller thinks is pending is gone; the rest of a unit of work runs in autocommit | the cancel's error says the transaction was rolled back (D41); `inTransaction` is right by then; M8's `transaction()` must treat `ECANCEL`/`ETIMEOUT` as possibly rolled back |
| After an attention is acknowledged, ASE sometimes answers out of step: an extra DONE (15.7), or the next request thrown away and answered with a bare DONE (16.0; 15.7 for language commands), in 2-10 % of cancels (03 §8.4) | the next request gets an empty answer, later ones each other's; a statement silently never runs | after every acknowledgement the session probes until a probe is answered (D41); 1 200 cancels per server each followed by a marked request; integration tests on both servers. Any new request type (M9's DYNAMIC) must be checked the same way |
| Server-side crashes or connection drops on unusual requests (bare dynamic prepare with `?`, SINT1 parameters, a BLOB without its LOB usertype in an RPC on 15.7) | lost sessions | the documented rules (always `create proc` prefix, never SINT1, LOB usertypes in calls); fuzz and integration tests stay on documented paths |
| ASE 16.0 SP03 misreads a named numeric RPC parameter of another precision or scale than the procedure's: wrong values stored, the server task killed, the cached plan poisoned for every client (03 §3.2) | silent data corruption | `callProcedure()` refuses a numeric without a precision (D39); docs tell callers to give the procedure's size, or call positionally. M9 (DYNAMIC executes a compiled procedure) must check the same |
| Password-encryption variants differ by client capability/server version | can't log in to some servers | ENCRYPT3 and ENCRYPT4 proved on 16.0 SP03; jConnect uses the same MSG 30/31 exchange on 15.7; M2 tests run against 15.7 too |
| The `blieusong/ase-server` / `datagrip/sybase` images disappear from Docker Hub | no CI server | `mirror.gcr.io` copies; the blieusong Dockerfile can rebuild from SAP's (free, registration-required) developer edition installer. Don't re-host SAP binaries ourselves. |
| Docker Hub rate limits in CI | flaky CI | `tools/ase.sh`/`lib.sh` fall back to `mirror.gcr.io`; CI pulls from the mirror and retries a failed pull once |
| Charset edge cases (non-Latin params on iso_1 servers, legacy charsets) | errors or mojibake | utf8 client charset; UTF-16 params for unrepresentable strings; tests on iso_1 and utf8 servers |
| Decoding performance in JS | slow large reads | sans-I/O hot path with no per-value closures; benchmark in M6 |
| TLS is tested against ASE 15.7's TLS 1.0 only: no available image has a licensed newer server (D43) | a TLS 1.2+ ASE behaves otherwise | the driver passes options to `tls.connect` and runs the same TDS code over any stream; 01 §8.2 lists what differs by version; M10's compatibility run should include a TLS 1.2 server if one turns up |
| ASE 15.7 ESD#1 kills the session when the first row of a batch request (`executeMany`) hits a batch-aborting error such as a conversion error; jConnect's `executeBatch()` too (03 §2.4) | the connection is lost, with error 21 "Fatal Error 706" | a server bug the driver can't avoid: documented on `executeMany()` and in 03 §2.4; the connection closes cleanly and the pool replaces it. Other rows, and 16.0, are fine |
| ASE 15.7 runs the packets after a stopped batch as requests of their own (03 §2.4) | row data run as SQL | `executeMany()` sends no request that holds rows past a packet boundary (D47); an integration test lays a LANGUAGE token out in a value and checks it never runs |
| Licensing contamination | legal | clean-room rules in CLAUDE.md; only Apache/BSD sources may inform structure; no decompilation |
| Spec document is "Sybase Confidential" | legal | never committed; cited by title/page only; protocol docs are in our own words |

## Open questions

Record answers in the decision log when resolved.

1. ~~Named parameter syntax for `query()`~~ `:name`, plus `?` positional: D28.
2. ~~Default `quoted_identifier` on/off after login (jConnect/jTDS turn it on;
   Beekeeper wants it on). (M2)~~ On: D22.
3. ~~Date handling default~~ strings: D29.
4. ~~Should `execute()` offer `errors: 'report'`?~~ Yes: D30.
5. Password bytes for non-ASCII passwords: client charset, UTF-8 or Latin-1?
   (01 §7.2, VERIFY LIVE) (M2)
6. Does the 16 KiB LONGCHAR/LONGBINARY parameter cap depend on page size?
   (02 §8) (M5.3; jConnect switches to BLOB above 16 384 bytes whatever the
   server, M5.2)

## Decision log

| # | Decision | Why | Where |
|---|---|---|---|
| D1 | Sans-I/O protocol core | capture replay, exhaustive chunk tests, fuzzing | ARCHITECTURE |
| D2 | Session byte order little-endian | client-chosen and honoured by the server for every field except the NUMERIC magnitude and the packet header | 02 §3.1, reference-clients.md |
| D3 | Client charset `utf8` by default | server converts from any server charset (verified on iso_1, 16.0) | 02 §5, reference-clients.md |
| D4 | `query(sql, params)` = LANGUAGE + params, not DYNAMIC | works for `?` anywhere; jConnect/jTDS fall back to it | 03 §4.6, reference-clients.md |
| D5 | One request per connection, FIFO queue; concurrency via Pool | TDS dialog is half-duplex | ARCHITECTURE |
| D6 | Exact numerics as strings, bigint as `bigint` by default | lossless by default | ARCHITECTURE |
| D7 | Zero runtime dependencies | Electron/embedded consumers, supply chain | ARCHITECTURE |
| D8 | `set textsize 2147483647` after login | the default textsize (32 KB) truncates LOBs; every SAP client does it | reference-clients.md |
| D9 | Apache-2.0 license, NOTICE file (confirmed by the owner) | permissive; allows porting from go-dblib/AdoNetCore with attribution | ecosystem.md §6 |
| D10 | Node >=22.12, TypeScript 7 (typecheck), tsdown (dual ESM/CJS), Vitest 5, Biome 2 | current tooling; Beekeeper's Electron 44 runs Node 24; Beekeeper's Jest needs CJS | ecosystem.md §5 |
| D11 | API per ecosystem.md §4.3: buffered `query()`, streaming `execute()`, `callProcedure()`, `AseError` with `code` | GUI and library consumers; no callbacks | ecosystem.md §4 |
| D12 | `query()` rejects with `ServerError` (partial results + messages attached) after draining to the final DONE | the connection stays usable; matches mssql | ecosystem.md §4.3 |
| D13 | Legacy charsets beyond utf8/iso_1/ascii go through a `codec` hook, with `iconv-lite` as an optional peer | zero deps for the common case | ecosystem.md §5.7 |
| D14 | One canonical capability set (01 §5.4): WIDETABLE, INT8, unsigned, DATE/TIME, BIGDATETIME+USECS, UNITEXT...; response NO_TDSCONTROL + NOTDSDEBUG; never SINT1/106/NOEED | native types, ROWFMT2 metadata, no silent downgrades | 01 §5.4, 02 §6, 03 §0 |
| D15 | Encrypt passwords by default (ENCRYPT3, RSA-OAEP SHA-1 via node:crypto); plaintext only when the server doesn't offer it or the user disables it. `passwordEncryption`: `require` (default since Dec 2026, #139) asks with `lseclogin = 0xA1` and fails with `ELOGIN` if the server offers only MSG 1 or 14 (pre-15.0.2 schemes); `prefer` (the old default, `auto`) logs in again there on a new connection with the password in clear, opt-in as in jConnect and ODBC, since anything that answers the connection can ask for it; `disable` sends it in clear. An ENCRYPT4 offer (MSG 35) is answered with a random session key that is never used. The remote password (REMPWD3) reuses the login password's ciphertext, as jConnect does | works on every tested server (16.0 and 15.7, LIVE), required where `net password encryption reqd` is set (1640 otherwise, LIVE); the retry in clear only happens where encryption can't, and only when asked (`prefer`), so a server or impostor that skips RSA can't get the password in clear silently; TLS with certificate verification is what protects against an active attacker | 01 §7 |
| D16 | End of request = EOM consumed; never key on a specific DONE flavour; message boundaries from EOM only, never packet type | observed DONE vs DONEPROC endings, and a packet-type switch mid-login | 01 §2.1, 03 §5.6 |
| D17 | Cancel = in-band ATTN packet, then drain to `DONE_ATTN`, always consuming the ack (and then resynchronising: D41) | ASE 16 never sets ATTNACK and acks even when idle | 01 §10, 03 §8 |
| D18 | `PacketReader` yields packets, not whole messages; each carries its message's first type and EOM. The receive limit is 65535 until the login response is read, then the negotiated size | large results stream into the token parser; the server switches to the negotiated size inside the login response | 01 §2.3, §3 |
| D19 | `TokenStreamParser` takes a `Map` of decoders by code and is generic over the token union. A decoder of a token with a length reads from a reader holding just the body (over-reading is `EPROTOCOL`, leftovers are skipped); no-length tokens read the stream and are retried after more data. Tokens without a decoder are skipped and reported via `onSkip`; `endMessage()` rejects a token cut off by EOM; errors are sticky | decoders can loop to the end of a body and can't run into the next token; the session owns message boundaries | 03 §1.2, §1.4 |
| D20 | Token decoders return what was sent, as plain objects: status bits stay raw, with helpers (`hasMore`, `rowCount`, `loginStatus`...), and ENVCHANGE keeps unknown types. The one normalisation is dropping the trailing newline of message text. PARAMFMT/PARAMFMT2 set `ctx.paramFormat`; PARAMS values come from the `src/types` codecs (a type without one gives its raw data bytes until M3.2/M4.1, D25) | the debug hook shows the wire faithfully; the session decides what a token means | 03 §5.5, §6.1, §7.1 |
| D21 | Login record defaults: `llanguage` empty (the login's default language, as CT-Lib and jTDS send it), app name `sybase-ase-node`, program `ase-node` with the package version, `lhalogin = 0`, `ldmpld = 1`, every notify flag on. The user name must fit in 30 bytes of the client charset, and language and charset be Latin-1 and fit (else `RangeError`); the password is cut to its first 30 bytes; descriptive names go in the client charset, `?` for a character it holds in more than a byte or not at all, cut to fit (#92, 01 §6.3) | ASE (16.0 and 15.7) stores only 30 bytes of a password and only those log in, plaintext or encrypted; truncating a user name would log in as someone else; the LANG ENVCHANGE still reports the language | 01 §4.1, §7.1 |
| D22 | Setup batch after login, one LANGUAGE request: `set textsize 2147483647`, `set quoted_identifier on`, `set chained off`, `set ansinull off`, `set transaction isolation level 1` (since M8, D45: `session.isolationLevel`), then `use [<database>]` when one is configured; `session.init` SQL follows as its own request. All three options are sent explicitly and are configurable (`session.quotedIdentifier/chained/ansiNull`). The database name is bracket-quoted with `]` doubled | `quoted_identifier` on is what jConnect and jTDS do and what Beekeeper wants; chained and ansinull off are ASE's defaults, sent so the session state never depends on the server's or a login trigger's; brackets delimit whatever `quoted_identifier` is (LIVE 16.0 and 15.7: `use "db"` is a syntax error with it off); one round trip | 03 §11.5-11.6, reference-clients.md |
| D23 | `connect()`: `connectTimeoutMs` (default 15 s) covers the socket, login and setup, and runs out with `ETIMEOUT`; `signal` aborts with `ECANCEL`; the `socket` hook gets `{ host, port, signal }`, and its non-`AseError` rejections become `ECONNECT`. The spid is the login DONE's count. `close()` sends LOGOUT, waits up to 2 s for the DONE and up to 1 s more for the server to close, then destroys, and never rejects. The `'close'` event carries an error only when the connection failed (`ECLOSED` when the server dropped it, `ESOCKET`, `EPROTOCOL`) | a server that accepts TCP but never answers must not hang the caller, at connect or at close (a link that died silently never answers the LOGOUT, and the server rolls back on the disconnect anyway); the login DONE's count equals `@@spid` on 16.0 and 15.7, plaintext and encrypted (LIVE), so no extra query; a killed session gets a bare TCP close (LIVE), which only the event can report | 01 §6.2, §9 |
| D24 | The password goes out in the client charset (utf8, or the `charset` option), plaintext or encrypted, cut to 30 bytes | ASE stores a password in the server charset and doesn't convert it at login (LIVE): a non-ASCII password logs in from a utf8 client to the utf8 15.7 server, and from no utf8 client to the iso_1 16.0 server, SAP's isql `-Jutf8` included; isql `-Jiso_1` gets in there. So sending the client charset's bytes is what SAP's clients do, and on an iso_1 server `charset: 'iso_1'` logs it in (LIVE, M4.3) | 01 §7.1 |
| D25 | Values are framed and decoded in two steps: `readValue` finds every datatype's value (length classes of 02 §2.1-2.2, text pointers, BLOB chunks and locators), then a per-datatype decoder makes the JS value; a datatype without one gives the raw data bytes. ROWFMT/ROWFMT2 set `ctx.rowFormat` and clear the COMPUTE formats; ALTFMT adds to `ctx.altFormats` by compute id. `ColumnMetadata.type` comes from the usertype when it is a system type, else from the datatype (and its length for the "N" types); like jConnect, alias types name their base type (sysname → varchar, nchar → char, timestamp → varbinary), and `userType` tells them apart. Catalog, schema, table and base column appear only for a column of a table | a ROW can never desync, so the decoders of M3.2/M4.1 plug in one type at a time; the usertype survives capability downgrades (bigint as NUMN, date as DATETIMN), the wire type doesn't; jConnect's `getColumnTypeName` is what JDBC tools show (LIVE) | 02 §2.2-2.4, 03 §1.4, §5.1-5.3 |
| D26 | The session charset follows `set char_convert`. The login's CHARSET ENVCHANGE gives the server charset (its old value). After login an ENVCHANGE is a best guess for the rest of its response: an empty new value means the server charset, and `"" → x` (conversion back on) means the charset before `off`. After any SQL with `set char_convert`, or a response with a CHARSET ENVCHANGE, the session reads `@@client_csname` with `print 'sybase_ase_node_csname:%1!', @@client_csname` (an informational message, which isn't passed on; the prefix tells it from other number-0 messages such as `set statistics time on`'s) and uses that; NULL prints as NUL characters and means the server charset. A `select` would begin a transaction in chained mode on ASE 15.7, a `print` doesn't (LIVE, #93). A charset the driver can't convert closes the session with `ECHARSET` | ASE 16 sends `utf8 → ""` for `off`, `"" → iso_1` for `on` though it converts to utf8 again, and nothing at all for `set char_convert utf8` after `off`; `@@client_csname` matched the bytes on the wire in every case (LIVE). `set char_convert off` is the usual advice for error 2402, so users run it | 02 §5.1 |
| D27 | `query()` results: a result set per ROWFMT/ROWFMT2, hidden columns dropped from `columns` and rows (`ColumnMetadata.index` keeps the row-format position); `rowCounts` from every DONE, DONEPROC or DONEINPROC with `DONE_COUNT`, so statements inside a procedure count too; `returnStatus` is the last RETURNSTATUS; COMPUTE rows are result sets of their own, as jConnect returns them: the select's rows split at each compute row, which is a result set with `compute` (`{ id, by }`, by-columns as names) and columns named `sum(price)` (ALTNAME is always empty), typed by the datatype since ALTFMT's usertype is the operand's (but for `min`/`max`). ORDERBY, CONTROL, browse-mode tokens and an EED's extra-data PARAMFMT/PARAMS stay out of the result for now. Object rows are plain objects, the later of two same-named columns winning (`__proto__` is defined as a property). The request fails on an error-severity message or `DONE_ERROR`, after EOM, as a `ServerError` with every message and `partial` (the whole `QueryResult`); it stands for the first error-severity message, or for a `DONE_ERROR` with informational messages only (3621 "Command has been aborted" is class 10) the last message, or a stand-in when there is none. `inTransaction` is the last DONE's `DONE_INXACT`. `'message'` carries the messages of requests the driver makes on its own after connect (the logout); a query's are in its result | GUIs keep what a failing batch returned (raiserror doesn't stop it, LIVE); COMPUTE rows silently dropped would be data loss in a SQL editor, and one result set per compute row is what isql's interleaving and jConnect (`getMoreResults`) show (jConnect then fails to describe a `compute` without `by`, JZ0P8, and jTDS can't read COMPUTE at all, LIVE); `rows` still holds every row of the first select; a hidden column was never asked for; a DML `exec` reports its counts only through DONEINPROC; `inTransaction` from INXACT, not TranState (03 §5.5) | 03 §5.4-5.7, §6.3, ecosystem.md §4.3 |
| D28 | Named parameters are `:name` (object params), with `?` for positional; both are rewritten to `@pN`. A `:name` inside string literals, quoted identifiers and comments is left alone, and so is a native `@var` | `@name` collides with `declare @x` and ASE's own variables in the batches a GUI runs; `:name` is what Beekeeper's other drivers expose | M5.1 |
| D29 | Date/time types decode to **strings** by default (`types.dateTime: 'string'`, ISO-like, no time zone applied; `'date'` is opt-in). `bigint` stays `bigint`, exact numerics stay strings (D6) | a GUI must show what the server holds, without time-zone shifts or millisecond loss (datetime ticks, BIGDATETIME microseconds) | 02 §4, M4.2 (D33) |
| D30 | `execute()`/`query()` take `errors: 'throw' \| 'report'`. `'throw'` stays the default (D12). `'report'` resolves with the `QueryResult` and the `ServerMessage`s, error-severity ones flagged, so every result set around a failing statement is kept. As built (M6.1): the flag is the message's `severity` (above 10), and a `done` event's `error` marks the statement that failed; `callProcedure()` takes the option too | Beekeeper runs multi-statement scripts and shows each result set and error in its own tab | M6.1 |
| D31 | Observability: the `debug` connect option is a function hearing `{ kind: 'packet', dir, bytes }` (whole packets, header as received, sent ones as written), `{ kind: 'token', token }` (each decoded server token after its packet, values mapped by the request's `types` since D33; a skipped one as `{ type, skipped: true, code, length }`) and `{ kind: 'state', from, to }` (the session's states, `loggingIn` included). One `undefined` check per event when unset. An error the hook throws is rethrown on `process.nextTick` as an uncaught exception, as diagnostics_channel does, and the driver carries on. `conn.query()` runs through the `sybase-ase-node:query` tracing channel (`tracePromise`, context `{ sql, connection, host, port, user, database, spid }`) only while it has subscribers. `sybase-ase-node/debug` exports `captureTraffic(path \| stream)`, whose `hook()` writes packets as capture-proxy JSONL, numbering connections per hook and starting a new one after a close; a `debug/package.json` stub resolves the subpath for `moduleResolution: node10` | our traffic reads in capture-dump, capture-to-pcap and the test helpers, so it can be diffed with jConnect's; tracing channels are what APM tools (dd-trace, OpenTelemetry) subscribe to; a debug tool must not change what it observes; old TypeScript and bundlers ignore `exports` | ecosystem.md §2.9, §4.2 |
| D32 | The M4.1 types decode as: unsigned ints like the signed ones (`number`, `bigint` for 8 bytes, or as `types.bigint` says); with `types.dateTime: 'date'` (D33), `date` to a `Date` at midnight, `time` to a `Date` on 1900-01-01, `bigdatetime` and `bigtime` likewise with the microseconds cut to milliseconds, all with the wall-clock time in the UTC (or, with `timeZone: 'local'`, local) fields like `datetime`, and by default to strings (D29); unichar, univarchar and unitext to strings from UTF-16 in the session byte order, a lone surrogate kept as it is (`Buffer#toString('utf16le')`, not `TextDecoder`), an odd byte count `EPROTOCOL`; text, xml, sensitivity and boundary in the session charset; image to `Buffer`; a text pointer with no data to an empty value, only a pointer length of 0 being NULL; BLOB by blob type (3 text, 4 bytes, 5 UTF-16 or UTF-8 by serialization, Java and SCSU raw bytes); LOB locators (BLOB 6-8) to their 24 opaque bytes, NULL when there are none; INTERVAL raw bytes | a date or time decodes to the same `Date` whether it came natively or downgraded to DATETIMN (a time downgrades to day 0 plus its ticks, 02 §3.6), so only bigdatetime and bigtime depend on the capability set, and only in precision (1/300 s when downgraded); the string forms that keep microseconds are M4.2's default `dateTime: 'string'` (D29); ASE refuses to make a lone surrogate (LIVE), so keeping one is only defensive, and the odd byte count it can't make either; `set textsize` can cut a value to no data without making it NULL (LIVE); a NULL locator variable has locator length 0 (LIVE) | 02 §3.2-3.15 |
| D33 | Type options (`types`): `bigint: 'bigint' \| 'string' \| 'number'` (INT8, UINT8 and 8-byte INTN/UINTN), `decimal: 'string' \| 'number'` (numeric, decimal, money, smallmoney; `Number()` of the exact string), `dateTime: 'string' \| 'date'`, `timeZone: 'utc' \| 'local'`; defaults `bigint`, `string`, `string`, `utc`. Set on the connection and per request (`RequestOptions.types`), merged choice by choice and checked before anything is sent (`TypeError` for a key that is no option, `RangeError` for a choice that is none; an `undefined` choice is none). The session sets each message's mapping in `ParseContext.types` as it sends it (`send()`), the driver's own requests (login, setup, `init`, `@@client_csname`, logout) the defaults, and the value decoders read it there, so the debug hook's tokens carry the mapped values (packets stay exact). Date strings are ISO 8601 with a space, with the type's fraction digits whatever the value (datetime and time 3, smalldatetime none, bigdatetime and bigtime 6), the calendar date from the day count by integer arithmetic (Hinnant's days-to-civil), keyed on the wire type (no usertype hints, which the decoders use only to tell unichar from binary). A `local` Date is built with `setFullYear` then `setHours` on a Date at noon | GUIs want what the server holds (D29), JSON consumers strings for 64-bit integers, app code numbers and Dates; per request, so one connection can serve a grid and application code. A misspelt key (`datetime`) would otherwise give the default silently. Setting the mapping with the message, not the request, keeps M5's RPCs and M6's attention drain from decoding by the last request's choices, and the driver's own requests from the user's. Mapping while decoding costs one property read per value, where mapping finished rows would make every value twice. The driver's capabilities always bring the native date and time types (asserted live, M4.1), so formatting by usertype would only help other clients' downgrades. The space form is also an ASE literal. `new Date(y, ...)` maps years 0-99 to 1900-1999; `setHours` takes only the day from the noon Date (clear of DST changes, and a skipped day such as Pacific/Apia's 2011-12-30 still gives the same result as `new Date`), and reads a count of ms as wall-clock time, so a skipped time moves on by the gap and a repeated one is its first occurrence, as `new Date(y, m, d, h)` does (unit-tested in America/New_York) | 02 §4, ARCHITECTURE "Data types" |
| D34 | Charsets (M4.3): the `charset` option names the client charset (lowercased, default `utf8`). A name resolves to a codec once per session: the `codec` hook, `(name) => { encode, decode } \| undefined \| null`, first; then the built-in `utf8`, `iso_1`, `ascii_8`, `ascii_7` and every other single-byte charset, converted with **ASE's own tables** (recorded from the server, `src/charset/ase-tables.ts`); then, for the multi-byte ones, iconv-lite, an optional peer (`^0.6.3 \|\| ^0.7.0`) loaded with a synchronous `createRequire` the first time a charset needs it, through an explicit ASE-name table that refuses the codes ASE's charset lacks (eucgb, eucksc, deckanji, eucjis, big5). `iconvLiteCodecs(iconv)` is exported for apps that bundle the driver. cp932 (mapped the JIS way by ASE) and euccns get no codec. No codec, or a hook that throws or returns no `{ encode, decode }`, is `ECHARSET` naming iconv-lite or the option: before any traffic for the requested charset (the password is checked then too), closing the session for a server's fallback or `set char_convert`. Encoding never sends what ASE would read as something else: the tables refuse what they lack, utf8 refuses lone surrogates, and a codec that isn't built in must round-trip (`ECHARSET` naming the first lost character); anything a codec throws is `ECHARSET`, and a `decode` that throws closes the connection | ASE stores what it reads, silently: text encoded with vendor tables that differ from ASE's was stored changed or as U+FFFD with no message (LIVE: `ک` in cp1256, `똠` in eucksc, `€` in eucgb, `╣` in cp852), so only ASE's tables are safe, and with them a value reads the same whether the server or the driver converts it. The tables are 256 bytes each and cover every single-byte charset ASE has, so most legacy servers need no dependency; recording them on the wire is what CLAUDE.md asks for. A charset is needed synchronously while a response is decoded (an ENVCHANGE mid-response), so loading can't be async. A function covers every charset a session may switch to, which one `{ encode, decode }` object (the issue's sketch) can't, and asked first it can also re-read one (cp1252 text in an iso_1 database). `TextDecoder` can't encode and reads `latin1` as windows-1252 | 02 §5.4-5.5 |
| D35 | Differential tests (M4.4) compare the driver with jConnect over a corpus of queries (`test/differential/`), opt-in (`RUN_DIFFERENTIAL=1`) and nightly in CI, never on PRs. jConnect's values are `getString()` (binary as hex). The driver's values are compared exactly; only jConnect's are brought to the driver's form, by a per-type normalisation table that states the reason for every intentional difference. A case lists the server errors it expects, and jConnect must raise exactly those, so a case that fails alike on both sides can't pass while comparing nothing. A new difference is a bug until the wire says otherwise. The driver keeps its own behaviour where they differ: nullable char(n) values unpadded (jConnect sets response capability 34, NOSTRIPBLANKS, and the server pads them for it), nullable binary(n) unpadded (jConnect pads them itself), decimals in plain digits, dates and times with their type's fixed digits, LONGCHAR/LONGBINARY columns named by usertype (char, binary) where jConnect says varchar and varbinary | a second implementation, SAP's, catches decoding bugs no golden vector was written for; it agreed on all 300 datetime ticks, every iso_1 byte and every type's boundaries | TESTING.md §4, 02 §3.9-3.10 |
| D36 | Placeholders (M5.1, `src/sql/`): parameters are `@p1`...`@pN`, from 1, in order of the `?`s or of each `:name`'s first appearance (one parameter per name, however often it appears). When the SQL's code has a variable by one of those names (`declare @p1 int`), compared lowercased, the prefix takes underscores until none does (`@p_1`...). One scan finds the placeholders as ASE 16 reads a batch (LIVE, 03 §2.2): `'...'` with `''`, `"..."` with `""`, `[...]` with `]]`, `--` up to `\n` (a lone `\r` doesn't end it), nested `/* */` in which quotes mean nothing, and no backslash escapes. A `:name` is a Unicode letter or `_` then letters, digits and `_`, and isn't one after a word character or another `:` (`lbl:select 1` is a label, LIVE). A replacement that would touch a word character is spaced off it (`?1`, `select?`, `??`). An array binds `?` only and a plain object (of any realm) `:name` only; the other kind of placeholder is an error, as ASE takes neither (a `:name` in code is error 102, LIVE); anything else is a `TypeError`. Each bound parameter keeps its `key` (index or name) for later messages. `EPARAM` for: more or fewer values than `?`s; a `:name` with no value (own properties only); a value no `:name` uses; more than 65 535 parameters (the 2-byte count of PARAMFMT/PARAMFMT2; ASE 16 takes that many, LIVE, but PARAMFMT's 2-byte length fits only some 4 000, so M5.3 needs PARAMFMT2 for big requests). The messages give line and column, a placeholder hidden in a literal or comment or after a word character, and a literal or comment never closed. The `sql` tag (`src/sql/statement.ts`) makes a frozen `{ sql, params }` with a `?` per value, and rejects at once a value that lands in a literal, identifier or comment, or a `?` or `:name` written in the template | `@p1` reads as "parameter 1" in server messages. Renaming keeps a batch's own `@p1` legal. ASE rejects a parameter the text doesn't reference (error 3801), and an unused value is mostly a placeholder written inside a literal (`'%:q%'`), which the error then points at, so it fails rather than being dropped. Reading literals and comments as ASE does keeps a `?` in a comment from shifting every value after it. The `sql` tag's checks fail where the template is written, not at a server syntax error | 03 §2.2 |
| D37 | Parameter encoding (M5.2, `src/types/param-encoder.ts`, `param-types.ts`): a value with no type: `null`/`undefined` → VARBINARY(255) NULL; boolean → BIT; number → INTN(4) in int32, INTN(8) as a safe integer, else FLTN(8) (NaN, ±Infinity `EPARAM`); bigint → INTN(8), UINTN(8), NUMN(p,0) up to 38 digits; string → VARCHAR(255) up to 255 bytes, LONGCHAR(2³¹-1) up to 16 384 bytes in the server's charset, then BLOB 3 in the server's charset, when the session's charset and the server's hold it, else UTF-16 (LONGBINARY usertype 35, BLOB 5), as also for a U+0000 the server would convert; Uint8Array → VARBINARY, LONGBINARY, BLOB 4 by the same sizes; Date → BIGDATETIMEN by `types.timeZone` (DATETIMN(8), rounded to 1/300 s, on a server that didn't grant request capabilities 93/94, rather than `EPARAM`: Dec 2026, #139); anything else `EPARAM`. `''` is sent as `' '`, an empty binary as `0x00`. The encoder takes the session charset and the server's (`ParamContext.serverCharset`; unknown, only ASCII counts as held, and a typed varchar is measured at 4 bytes a code unit). A type is given as `{ type, value }`, a plain object with its own `type` and no keys but `type`, `value`, `length`, `precision`, `scale`, `output`: an `sql.*` descriptor (`sql.Int`, `sql.VarChar(20)`, `sql.Decimal(10, 2)`; a parameterised one may be left uncalled), a type object such as a column's metadata (its length, precision and scale count where its type takes them and they're in range), or an ASE type name in any case (`'int'`, `column.type`); the parameter's own `length`, `precision` and `scale` override the type's and must fit it. The descriptors' bad arguments are `RangeError`s, a parameter's `EPARAM`s. Integers are INTN/UINTN of their width (never SINT1 or a fixed type, which have no NULL); bit's NULL is INTN(1); numeric/decimal NUMN/DECN at the precision-based length, rounded half away from zero to a declared scale, numeric(p) being numeric(p, 0), or at the value's own precision and scale; money MONEYN rounded the same way; datetime ticks cut to the ms, rounded half up, never past the second's tick 299; smalldatetime rounded at 30 s, carrying into the next day; ranges checked; text BLOB 3 in the server's charset or else BLOB 5, unitext BLOB 5, image BLOB 4; a typed char or varchar BLOB past LONGCHAR, and `EPARAM` for a U+0000 its conversion would cut; a length is a floor, not a limit. A NULL sets status 0x20, an `output` 0x01. PARAMFMT, or PARAMFMT2 when PARAMFMT's length overflows and the caller says WIDETABLE was granted | jConnect's choices, recorded on the wire, except where the live server shows better (jConnect's session charset is the server's, so it never meets conversion): VARCHAR NULL fails in numeric columns (257) and VARBINARY NULL converts into every type but text; UTF-16 costs a varchar index (a table scan), so it's only for what the server can't hold; ASE's own rounding (datetime, money, string to numeric), so a parameter stores what the same literal would; LONGCHAR/LONGBINARY are cut at 16 384 bytes, counted in the server's charset, without a word, and jConnect switches to BLOB exactly there; BLOB 3 isn't converted, so it must be in the server's charset; a converted string ends at U+0000, silently; TEXT is refused in language commands, BLOB works everywhere. A plain object is no value, so `{ type }` can't be mistaken for one, and a column's metadata or `column.type` lets a GUI write a cell back as its column's type. A declared length doesn't bound a language parameter but bounds an RPC output one (LIVE), hence a floor. The context-free review found the BLOB 3, LONGCHAR-cap, U+0000, `numeric(p)` and column-metadata cases, each reproduced live | 02 §3.9, §3.13, §3.16, §5.2, 03 §2.2 |
| D38 | Parameterised queries (M5.3, `src/connection.ts`, `src/session/session.ts`): `query(sql, params, options)` takes a string with an array (`?`) or a plain object (`:name`), or a `Statement` from the `sql` tag, which carries its own values (`params` must then be left out: `TypeError`). Without `params` the SQL goes as it is, `?`s and all; with `[]` or `{}` its placeholders are bound, so a `?` is `EPARAM`. Binding (D36) happens at the call, and so does a snapshot of each value the caller could still change (a Uint8Array or Date is copied, a `{ type, value }` and its type object too: `snapshotParam()`); the values are encoded when the request runs, in the queue, in the session charset of that moment, into one message: LANGUAGE status 0x01, PARAMFMT (PARAMFMT2 when only it fits and WIDETABLE was granted), PARAMS. An output parameter (`output: true`) is `EPARAM`: a language command returns none, and 16.0 reads a NULL flagged RETURN as 0 (03 §2.2). The encoder gets the server's charset (the old value of the login's CHARSET ENVCHANGE, its codec resolved once; none, or no codec, is unknown) and the granted request capabilities: a type needing one the server didn't grant is `EPARAM` naming the bit (INTN(8) 51, UINTN 64, DATEN 71, TIMEN 72, BIGDATETIMEN/BIGTIMEN 93 and 94, univarchar 66, BLOB 3/4/5 55/57/84), with no fallback to another type, except an untyped `Date` (D37). Errors name the parameter as `?2` (1 first) or `:name`. The query trace has the SQL as given, no values. The request path (`Session.request()`, `RequestEncoder.sql()`, `src/session/encode.ts` since #96) is the one `execute()` will share (M6.1) | A `?` without values is plain SQL to ASE too (error 102), so `query(sql)` keeps sending text untouched, while values bind strictly. A request queued behind a `set char_convert` must be encoded in the charset that follows it, so encoding waits for its turn; the checks still run before any of its bytes are sent. Even on an idle connection the turn comes after the caller's next line, so without the snapshot a Buffer reused in a loop was sent with its last contents (found by the review, LIVE); a snapshot costs a copy of binary values only. Switching a parameter to another type behind the caller's back (a typed bigdatetime to datetime, losing microseconds) would store something else than asked; an old server's refusal is clearer. An untyped `Date` is the exception (Dec 2026, #139): it has no microseconds, and ASE stores the same value in a datetime column either way (LIVE, every ms of a second), and both test servers grant every bit. Parameter values are user data, which a tracing channel would spread to APM tools | 03 §2.2, 02 §3.16, §6 |
| D39 | Procedure calls (M5.4, `src/connection.ts`, `src/session/procedure.ts`, `src/protocol/requests/rpc.ts`): `callProcedure(name, params, { recompile, rowMode, types })` sends one DBRPC (DBRPC2 past 255 bytes when bit 87 was granted, else `EPARAM`; DBRPC isn't gated on bit 9, which every TDS 5.0 server has), options PARAMS when there are parameters and RECOMPILE when asked. `params` is an array (positional, empty names) or a plain object (named; `@` put before a key that lacks it; an empty name or two keys naming one parameter are `EPARAM`), bound and snapshot at the call like `query()`'s, encoded when the request runs. Errors name a parameter `[1]` or `@name`. `sql.Output(type, value?)` is `{ type, value, output: true }`, frozen, its type checked at once. A char or binary output without a length is declared LONGCHAR/LONGBINARY 2³¹-1; a named or output numeric or decimal parameter must give its precision (scale 0 if not given, as in SQL), else `EPARAM`, and so must a named bigint past 64 bits (NUMN); a positional input goes at the value's own size, as jConnect's does (Dec 2026, #139: the 16.0 misreading is of named parameters only, LIVE), the server converting it (more decimals than the procedure's scale is error 241, too many digits 247, not rounded); a bit output without a value starts at 0; a text, unitext or image output is `EPARAM`, as it comes back as a LOB locator. In a call a BLOB carries its LOB type's usertype (19, 20, 36), in a language command 0. The result is a `ProcedureResult`: the `QueryResult`, `returnStatus` (optional in the type, always there from ASE), and `outputParams` keyed as `params` gives them (the object's key, or the array index), from PARAMFMT(2)/PARAMS or RETURNVALUE tokens after the last RETURNSTATUS, but not the PARAMFMT/PARAMS of an EED with extra data (up to the next DONE). Named outputs match the sent name exactly, then ignoring case, else key as the name without `@`; positional ones by position among those flagged. A named value that is `undefined` is left out, so the procedure's default applies; in an array, `undefined` or a hole is NULL. A server error rejects once the response is in, `partial` holding the outputs too. Traced on the query channel as `exec <name>`, with `procedure` in the context, no values. `query()` still returns no output parameters | The server returns outputs in declaration order with the names sent, so names and flagged positions key them; keying by the caller's own keys reads back the way it was written. A declared size bounds an output (a VARCHAR(255) cuts a 600-byte value silently), so the widest is the safe default for char and binary, and LONGCHAR comes back whole. Numerics can't be widened: ASE 16.0 SP03 misreads a named numeric of another precision or scale than the procedure's, storing wrong values, killing the server task and poisoning the cached plan for every client (found by the review, LIVE), so the driver sends none at a size the caller didn't give; the procedure's size is the caller's to know (looking it up would cost a round trip and go stale). A bit can't be NULL (245). BLOBs with usertype 0 fail calls (3805) or drop the connection (15.7), and LOB usertypes fail language commands (3811), LIVE. `returnStatus` stays optional rather than invented when a gateway sends none | 03 §3.1-3.3, 02 §3.13, §3.16 |
| D40 | Streaming (M6.1, `src/session/execution.ts`, `src/session/response.ts`, `src/transport/transport.ts`): `conn.execute(sql, params, options)` returns an `Execution`, read once (a second reader is a `TypeError`): as an async iterable of `ResultEvent`s, through `rows()`, or with `collect()`. Events: `columns` (with `resultSet`, counted from 0), `row` (with `resultSet`), `done` (`rowCount?`, `more`, `error`, `inTransaction`, for every DONE, DONEPROC and DONEINPROC, and since Dec 2026 `token`, which of them: #139 found a trigger's count ahead of the insert's in `rowCounts` with nothing to tell them apart, so results also carry `statementCounts`: one per DONE/DONEPROC, a procedure (an `exec`, a call, a prepared statement) taking its last DONEINPROC count, which comes after its triggers' (LIVE): jConnect's `IGNORE_DONE_IN_PROC=true` for language commands and its `executeUpdate()` for procedures. Outside a user transaction a trigger's DONEINPROC carries TranState 1 and the procedure's own 2 (LIVE), but inside `begin tran` they match, so nothing is built on that), `message`, `returnStatus`; no `outputParams` event, because `execute()` of SQL returns none (D38) and procedure calls aren't streamed publicly yet (`callProcedure()` collects internally, keying outputs as before). `messages` on the execution holds every message so far for `rows()` and `collect()`, but only the errors when the events are iterated (they carry every message), so a script that prints a lot doesn't pile up: 100k `print`s kept 0 messages and grew the heap 0.4 MB iterated, 16.4 MB through `rows()` (LIVE); the end-of-stream `ServerError.messages` is likewise the errors (plus the message it stands for). The request is queued at the call, as `query()`'s is; what's wrong with the call (`EPARAM`, a bad option) fails the reading, not the call. Events wait in a queue; when more than `highWaterMark` (default 1000, a whole number ≥ 0) wait, the session pauses the transport, which stops between packets and holds the packets already received (and the stream's end), and resumes once half have been taken. Only the request in flight can pause; the end of its response always resumes. `collect()` replays what waits into a `ResultCollector` and from then on the reader feeds it directly (no event objects, no pausing): `query()` and `callProcedure()` are `collect()`ed executions. Server errors throw after the last event (`ServerError`, `partial` undefined), or reject `collect()` with the `QueryResult` as `partial`, unless `errors: 'report'`; a failure (socket, protocol) is thrown after the events received before it. `cancel()` drops what waits and ends the reading with `ECANCEL` unless the reader has seen the end, the request failed by itself, or the whole response is in and nothing the reader would get waits (then the reading ends as it would have, a `ServerError` included); queued, the request is never sent; in flight, M6.1 read the rest of the response and dropped it, the reading ending at the call (since M6.2 an attention stops the server and the reading ends once it has acknowledged, D41); it resolves once the connection is done with the request. Leaving a loop (`return()`) cancels without awaiting; `await using` cancels at the end of the scope (`Symbol.asyncDispose`). An execution must be read or cancelled: one left unread holds the connection (until `close()` or `pool.end()`, which cancel it, D50), and so does a request on the same connection made inside the loop (it waits for the loop, which waits for it; found by the review, LIVE). The driver can't tell that from a second caller legitimately queueing, so it's documented, not detected. `execute()` isn't traced on the query channel yet | An async iterator is the backpressure (ecosystem.md §2.4), and pausing between packets bounds memory to the mark plus one packet: 1M rows to a slow reader grew RSS by 14 MB at the default mark, 193 MB with no mark (LIVE, 16.0). One collect path keeps `query()` exactly what it was and avoids an event object per row there. A reader that wants rows only shouldn't see other events counted against it forever, so `rows()` drops them as it takes them. Throwing at the end, after every event, matches `query()` rejecting only once the response is in | 03 §8, §11.7, ecosystem.md §2.4, §4.3 |
| D41 | Cancel, timeouts and ping (M6.2, `src/session/session.ts`, `src/session/cancel.ts`, `execution.ts`, `abort.ts`, `src/transport/`): a request is cancelled by `execution.cancel()`, by leaving its loop, by `conn.cancel()` (the request in flight only; resolves at once when there is none), by `RequestOptions.signal` (`ECANCEL`, the signal's reason as `cause`) or by its timeout (`timeoutMs`, default the connection's `requestTimeoutMs`, default none: `ETIMEOUT`). All end in `ExecutionStream.abort(reason)`; the first reason counts. A request still queued is never sent and fails at once. For one in flight the events waiting are dropped, the session sends the attention (`06 05 00 08 00 00 00 00`; never with nothing in flight) and reads and drops the response up to the message holding a DONE with ATTN (or a packet with ATTNACK), ENVCHANGEs still applied; a dropped response that stops parsing is looked at only for its last 9 bytes, which must be a DONE with ATTN (the spec's tail check), and the parser is reset; anything else that doesn't parse is still `EPROTOCOL`. Then it sends **probes**, `select @sybase_ase_node_sync_<n>` (n counted per session), until a message answers one with error 137 naming its variable, and reads the answers to the probes sent after that one; at most 6 probes, else `EPROTOCOL`. Only then does the request fail with the reason, `inTransaction` taken from the last DONE, and `set char_convert` followed as after any request. When a transaction open before the request is gone after it, and the acknowledgement says it was aborted (TranState 3), the error's message adds that the transaction has been rolled back (same code and cause). `execute()`'s loop ends at once on `break`, and a later `next()` waits like `collect()`. The timeout counts from the send to the end of the response, not the wait in the queue (nor, since D51, time reading is paused for a slow reader). `cancelTimeoutMs` (default 5 000, 0 for none) covers the acknowledgement and the probes; past it the connection is destroyed with `ECANCEL_TIMEOUT` (its `cause` the reason), which the request then fails with. A DONE with ATTN when no attention was sent is `EPROTOCOL`. State `cancelling` from the attention until the connection is in step. One listener per `AbortSignal` however many requests watch it, taken off once none does (#109: a long-lived signal keeps none after the calls settle); the execution watches its signal for as long as the reader has something to get, after the response is in too. A cancel from the `debug` hook is safe: one heard as the request takes its turn means it is never sent, and packet events are emitted once a message is written whole, so an attention never lands inside it. `ping()` is OPTIONCMD LIST STAT_TIME through the same request path (so it takes `signal` and `timeoutMs`). `keepAlive`: `true` (default, probes after 30 s idle), `{ initialDelayMs }` (1000 or more: the system counts whole seconds and reads less as its own default, two hours on Linux) or `false`, on the driver's own TCP sockets only | The request fails once the server has stopped, not at the cancel call, so the caller finds the connection ready and `inTransaction` right (LIVE). A cancel can cost the transaction: stopping DML inside one made ASE roll it all back, with no message but the DONE's state (LIVE, found by the review), so the error says so, and M8's `transaction()` must not assume a transaction survives an `ECANCEL` or `ETIMEOUT`. ASE leaves a cancelled response unparseable when the attention lands in a `text` value it is converting (LIVE, found by the review: most cancels of 30 KB values, with the default utf8 client charset against an iso_1 server), yet still ends it with the DONE(ATTN), hence the tail check.. The probes are there because the acknowledgement isn't the end of it: after it 15.7 sends an unasked DONE or throws the next language command away, and 16.0 throws the next request away, each answered with a bare DONE, in 2-10 % of cancels of every kind (LIVE, 03 §8.4); read as the next response, that is an empty result for the next query and every later one answered with its predecessor's rows, or an insert that never ran. The probe is a language command because 15.7 answers an OPTIONCMD while still set to drop the next language command, and a compile error because it is answered the same under `noexec`, `parseonly`, chained mode and inside a transaction, where anything that must run isn't; error 137 quotes the variable, so an answer names its probe, and the per-session count keeps an old answer from naming a new one. 1 200 cancels per server, each followed by a marked request, all in step. jConnect sends no probe (`jconnect/cancel.jsonl`). No request timeout by default: a GUI's report may run for minutes (ecosystem.md §2.3); from the send, so ten queued 1 s queries with a 5 s timeout don't fail for waiting. OPTIONCMD for ping: no SQL, so no transaction in chained mode (15.7 begins one for `select @@trancount`) and an answer under `noexec`. Keepalive on, as tedious and mysql2 have it: a firewall that dropped an idle connection otherwise shows as a request that never returns | 01 §10, 03 §7.2, §8, ecosystem.md §2.3 |
| D42 | Connection failures (M6.3, `src/transport/transport.ts`, `src/session/session.ts`): the transport reports a stream that ends part-way through a packet or a message as `ECLOSED` ("the server closed the connection part-way through a message", the `PacketReader`'s `EPROTOCOL` as its cause), once a whole packet has come; before that it stays `EPROTOCOL` (a peer that sends a few bytes and closes, a TLS port's alert, isn't speaking TDS), and bytes that can't be TDS still fail with `EPROTOCOL` as they arrive. When the session closes, for whatever reason, it keeps the reason: the request in flight fails with it, `close` is emitted once with it, and a request queued behind it or made later fails with `ECLOSED` ("the connection is closed: <reason>", the reason as its cause; a bare `ECLOSED` after `close()`), checked before its message is encoded, so a queued request with a value that couldn't be sent fails with `ECLOSED`, not `EPARAM`. Bytes with no request in flight are `EPROTOCOL`: a whole packet as it arrives (as before), bytes left in the reader when a response ends (the request fails), and fewer than a packet's that came while idle, found when the next request would be sent (it isn't: `ECLOSED`, that `EPROTOCOL` its cause). Nothing printed for `@@client_csname` (noexec, parseonly) keeps the charset. Fuzz tests (`test/unit/fuzz/`, fast-check) give each protocol case a time limit with Node's vm watchdog (`runInContext` with `timeout`), which terminates synchronous code called from inside it, and each session case one with a timer | ASE ends a killed session with a FIN wherever it is, mid-packet when it was sending (LIVE, 16.0 and 15.7, 01 §9): that is a lost connection, not a driver or server bug, which `EPROTOCOL` says. A queued request was never sent, so it shouldn't wear the in-flight request's `ESOCKET` (it never touched the socket) yet should say why the connection is gone. Stray bytes read as the start of the next answer misframe it, and the request then waits for good (found by the review, and by the session fuzz once it stopped rescuing hangs); ASE sends nothing between responses, the 15.7 DONE after a cancel included, which comes while a probe is out. A `char_convert` in a comment or a literal, under `noexec`, is no protocol error (found by the review, LIVE). A synchronous infinite loop can't be stopped by a promise timeout or Vitest's (the worker never yields), and a worker per case costs more than the case; the vm watchdog stops one where it is | 01 §9, 02 §5.1, ARCHITECTURE "Session layer", "Transport", TESTING §1 |
| D43 | TLS test server (M7.1): **native SSL on the ASE 15.7 container** (`docker/tls/ase157-entrypoint.sh`), port 5443, compose profile `tls` and the 15.7 CI job (`ASE_TLS_PORT`), not a TLS-terminating proxy. Certificates are committed (`docker/tls/`, regenerated by `gen-certs.sh`): CN = server name `DKSYBASE`, SANs for localhost, `127.0.0.1`, `::1`; the key encrypted, as ASE requires; everything expires 2037-12-31; plus an unrelated `wrong-ca.crt`. Until the `tls` option (M7.2), the endpoint tests reach it through the `socket` hook, and pin what M7.2 must do: `SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS`, one TLS record per TDS packet, Nagle off (01 §8.2) | The 16.0 SP03 image is Express Edition: its license has `ASE_CORE` only, and ASE refuses the listener ("No license! Cannot enable SSL feature.", LIVE). The 15.7 image is Developer Edition, whose license includes `ASE_ASM`. A real server shows what a proxy can't: TLS 1.0 only, the empty-fragment login failure, requests stalled by packets sharing a TLS record (found by the review), CN = server name, how each port answers the wrong protocol (all LIVE, 01 §8.2). 16.0 SP02 (`datagrip/sybase:16.0`) works too but is a 3.3 GB pull and also TLS 1.0. Committed certificates need no setup step and let M7.2's unit tests use the same files; generating them in the container would need an export to the host. ASE 15.7 refuses an unencrypted key and any certificate expiring in 2038 or later (LIVE) | 01 §8, TESTING "Server matrix", `docker/tls/` |
| D44 | The `tls` option (M7.2, `src/transport/tls.ts`): `true` or options for `tls.connect`, which runs over the TCP socket (Nagle off) or the `socket` hook's stream. The driver adds `SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS` to the caller's `secureOptions`, SNI from `host` unless it is an address, and wraps the TLS socket in a stream that hands it a write only once the previous one has gone (`recordPerWrite`): a TLS record per packet. It makes the secure context itself, once, when the options are checked (options OpenSSL can't use fail there, `ETLS`, before anything is sent), and refuses the caller's `secureContext`. A `net.Socket` from the `socket` hook gets Nagle turned off. It doesn't allow TLS 1.0 by default; the caller opts in, and the version failure says how. Handshake failures are `ETLS` with a hint (a CA to pass; the certificate's CN as `servername`, only for a certificate with no DNS SAN and the caller's own CA; a port that didn't answer in TLS), and so are TLS errors after the handshake. A plaintext login answered with a TLS alert (`15 03` before any packet) is `ETLS` too, not D42's `EPROTOCOL`. `tls.host`, `port`, `path` and `socket` are refused | ASE needs all three (01 §8.2, LIVE): empty fragments break most logins, packets sharing a record leave a request unanswered (Node merges queued writes, corked ones included, into one record, so removing the cork isn't enough), and Nagle adds 40 ms to a request of several packets. Allowing TLS 1.0 by default would weaken every connection to modern servers for the sake of old ones. Node reads `secureOptions` only when it makes the context, so a caller's context would silently drop the empty-fragment fix (every 15.7 login then fails, found by the review); a pool can share the driver's context. Under public CAs, suggesting a certificate's CN as `servername` would invite trusting whatever name a peer shows. No new option for the server name: Node's `servername` is what `checkServerIdentity` checks, and Node falls back to the CN when a certificate has no DNS SAN, which is how ASE certificates look. A GUI needs a code to switch on to say "this port wants TLS", which `EPROTOCOL` isn't; the reset that sometimes beats the alert (01 §8.2) is caught too on Linux and macOS, as the alert's bytes arrive first; Windows drops them with the reset, so a reset before any byte is `ESOCKET` saying a TLS port may be why | 01 §8.4, ARCHITECTURE "Transport", README "TLS" |
| D45 | Transactions (M8.1, `src/session/transaction.ts`, `src/connection.ts`): ASE's statements as language requests through the `query()` path (queued, `signal`/`timeoutMs`, `ServerError`): `beginTransaction({ isolationLevel })` = `begin tran`, or `set transaction isolation level N` + `begin tran` in one request; `commit()` = `commit tran`, `rollback()` = `rollback tran`, with the session's level put back in the same request when a transaction set its own (`if @@trancount = 0 set transaction isolation level <session's>` after a commit, plain after a rollback; a flag per session, cleared once a response shows no transaction open); `savepoint(name)` = `save tran [name]`, `rollback({ savepoint })` = `rollback tran [name]` (names bracket-quoted). They nest as ASE does. `session.isolationLevel` (0-3, default 1) is sent in the setup batch. `transaction(fn, { isolationLevel })` gives `fn` a `TransactionConnection` over the same session: its requests are refused (`ETRANSACTION`) once `fn` has settled (at the call), while a nested `transaction()` runs (at the call), or once the server no longer has a transaction open (at the request's turn, through `ResultOptions.check`, unsent), and through a pooled connection once that is released; its `commit()`, `beginTransaction()` and whole `rollback()` are refused (`transaction()` ends the transaction; savepoints are fine); it emits no events; its `transaction()` nests with `save tran sybase_ase_node_sp_<n>`, one at a time, never with an isolation level of its own. A top-level `transaction()` rejects with `ETRANSACTION` while another runs on the connection (a flag per `Connection` object), and when a transaction is open as its turn comes (`Session.executeAtTurn()`: begun with `beginTransaction()`, SQL, or in chained mode by a statement). `fn` resolving while a nested `transaction()` still runs → rolled back, `ETRANSACTION`. `fn` resolving → `commit tran` (always sent, harmless when nothing is open), then `ETRANSACTION` if no transaction was open at the commit's turn ("transaction() committed nothing": the server rolled it back, or SQL `fn` ran ended it) or one is still open after it (`fn` left a `begin tran` open: everything rolled back); a commit that fails other than with a `ServerError` while the transaction is gone (a timeout, a lost connection) is `ETRANSACTION` "whether it committed is unknown"; nested: after `drain()`, `ETRANSACTION` if the transaction is gone. `fn` rejecting → `rollback tran`, or nested `rollback tran <sp>` (a plain `rollback tran` when nothing is open), falling back to `rollback tran` if the savepoint is gone; if that fails too the session is destroyed (`ETRANSACTION`, the error as cause), and `fn`'s error is rethrown either way. A begin that fails after the server began the transaction (a cancel) and a failed commit are rolled back. Every statement `transaction()` sends reaches the session through `live()` anew, so after a pooled connection's release it sends nothing (and destroys nothing); they take the connection's `requestTimeoutMs` (a first fix made them untimed, which hung `transaction()` on a dead link; found by the second review). Not traced on the query channel. New error code `ETRANSACTION`; `IsolationLevel` constants exported. `inTransaction` stays the last DONE's INXACT | ASE keeps a level set in a transaction for the session, and `commit`/`rollback` with nothing open are no-ops (both LIVE, 03 §11.4), so the helpers can always send them and must restore the level, only once the outermost commit is done (found by the review: an inner begin/commit pair dropped the outer's level). After the server rolls a transaction back, ASE runs what follows in autocommit (LIVE): letting `fn` carry on would commit statements one by one while `transaction()` then said nothing was committed, so the transaction's connection refuses them, as PostgreSQL does in an aborted transaction (found by the review). Nesting by "a transaction is open at the turn" (the first version) let two concurrent `transaction()` calls nest in each other's, the first committing the second's work before it failed; let chained mode's implicit transaction swallow a `transaction()` that then resolved without committing, which a pool's reset rolled back silently; and a `transaction()` left running on a released pooled connection commit the next holder's work (all found by the review, reproduced live). Nesting only through the handle, refusing what would be ambiguous, and re-checking ownership at every step close all three; savepoints are what other drivers (Knex, Sequelize) nest with. A second review found the handle's own gaps, all reproduced: requests through it during a nested call were undone by the nested rollback, its `commit()` committed and `transaction()` then said nothing was, and an outer `fn` returning before a nested call committed the nested work half-done. A connection whose rollback failed may still hold a transaction, and closing it is the only way to be sure. A commit cut short leaves its outcome unknown, which the error says rather than claim a rollback; concurrent top-level calls are refused, not queued, as a queue would deadlock a `fn` that calls `conn.transaction()` instead of `tx.transaction()` | 03 §11.4, ARCHITECTURE "Session layer", README "Transactions" |
| D46 | Pool (M8.2, `src/pool.ts`): `createPool(options)` takes the connect options (but `signal`) plus `max` (default 10), `min` (0), `acquireTimeoutMs` (30 000, `EPOOL_TIMEOUT`), `idleTimeoutMs` (30 000, idle members beyond `min`), `maxLifetimeMs` (0 = none; checked when idle and when given back), `validate: 'never'` (default) or `'onAcquire'` (ping an idle member, destroy it if no answer in 5 s), `onRelease: 'rollback'` (default), `'none'` or a function run after `'rollback'`'s work. Idle members LIFO, waiters FIFO; a member opens only for a waiter nothing else (opening, validating) is coming for, and goes to the longest waiting caller; a failed open (a session closed before the pool took it in included) rejects the longest waiting caller nothing else is coming for. Members being logged out count against `max` (and in `stats.total`) until closed. A new member that `session.init` left in a transaction is rolled back before its first hand-out, counting as supply for the waiters meanwhile (else more members opened, found by the second review). `acquire({ signal })` → `PooledConnection`, a `Connection` subclass made per hand-out over the pool's session (`live()` throws `ECLOSED` after `release()`, `state` reads `closed`, `inTransaction`/`database` as at release, `cancel/close/destroy` do nothing then; `close()`/`destroy()` before release close it for good, the pool forgets it; `await using` releases). `release()` (idempotent, never rejects) drains the holder's requests (the handle then freezes what it shows), then one request if needed (with `requestTimeoutMs`): `rollback tran` (+ isolation back) when a transaction is open or a level is to be put back, `use [<db>]` when the database differs from after setup; a function `onRelease` then gets a handle valid only meanwhile; failure, or a transaction still open, destroys the member. Members that close by themselves are forgotten at once (the session's `onClose`, which the pool holds and passes on to the holder as `close`), and `min` refilled. `pool.query/callProcedure/withConnection/transaction` are acquire-run-release (`options.signal` also bounds the acquire; the SQL's type and the options are checked before a connection is taken); `pool.execute()` returns an execution that acquires at the call and gives the connection back once the session is done with the request (`ExecutionStream.settled`), read or not; cancelled while acquiring, it never sends. `end()` rejects waiters and later acquires (`ECLOSED`), aborts connects, logs idle members out, and held ones when released; resolves when all are closed. `stats`: `total` (open, opening, closing), `idle`, `busy` (held, validating, resetting), `pending` | LIFO keeps few members warm and lets the rest age out; FIFO waiters are fair; rejecting a waiter with the connect error surfaces a wrong password or a down server at once instead of after the acquire timeout (as pg does); `'never'` by default as keepalive already finds dead idle links and a ping per acquire doubles round trips, `'onAcquire'` for those who want it; a per-hand-out handle stops a stale reference from running requests on a session another caller now holds; the reset sends nothing in the common case (`inTransaction` and `database` are known locally after `drain()`), and TDS 5.0 has no session reset, so only what the driver can see is undone (a user's `set`, temp tables and variables are documented as staying); a member that can't be reset or is in an unknown state is destroyed, as the server rolls back on disconnect. Found by the review: an unread `pool.execute()` held its connection for good though its response was in (a connection's doesn't block the next request), a session closed before adoption was handed out closed and its slot lost, a member being logged out let the server briefly see `max + 1`, and a released handle read the next holder's state | ARCHITECTURE "Pool", README "Pool" |
| D47 | `executeMany()` (M9.2, `src/types/param-batch.ts`, `src/session/batch.ts`, `Session.executeMany`): `LANGUAGE` status 0x05 + one PARAMFMT + a PARAMS per row, when request capability 99 is granted (now in the canonical set; EPARAM otherwise). **One format for every row**, widened only where no value changes: integers to the smallest covering int or numeric(p, 0); untyped ints and floats to float, refusing a bigint a double can't hold; money and smallmoney to money; char → varchar/longchar, char with unichar → univarchar, binary → varbinary/longbinary; an untyped NULL takes the column's format. Every other mix is EPARAM naming the parameter and both rows, telling the caller to give it one type: typed floats, numerics and dates are rounded to their type when encoded, and a float next to a numeric would reach the server as a numeric of the float's decimals (3624 for a narrower column, where a float is rounded). BLOBs (text, image, unitext) are EPARAM: ASE runs row 0, then 16817. **Requests of one packet each** (a row bigger than a packet alone), all encoded before the first is sent and sent in one turn, so nothing goes between them; one that stops sends no more. **Results**: `rowCounts` (one per row run; 0 for a failed row; -1 under nocount), `rowsRun`, `rowErrors` ({row, error}; `row` undefined for a statement that ran no row: compile errors, syntax errors, 16816). A row the server aborted with severity-10 messages only (3624 then 3621) is failed, with the 3624; a row a trigger rolled back (TranState 1 → 3 inside it, no message) is failed with a driver message, number 0. `errors: 'throw'` (default) rejects with the first error as a `ServerError` carrying `row` and the `BatchResult` as `partial`; `'report'` resolves. A cancel, timeout or lost connection rejects with the `BatchResult` so far as the `AseError`'s `partial`. A row-level failure (duplicate key, check, NULL, FK) lets the later rows run and leaves a transaction open; a batch-aborting one (conversion, overflow), an error in a trigger's statement or a trigger's rollback stops the batch, and the first two roll back an open transaction. Rows are not atomic: wrap the call in `transaction()` for all-or-nothing | Measured 4 times faster than a `query()` loop in autocommit, 5-6 times in a transaction (docs/benchmarks.md). One-packet requests: ASE 15.7 parses each packet after the one where a batch stopped as a request of its own, so row data at a packet's start could run as SQL (LIVE, found by the review); 16.0 SP03 doesn't, but no other server was tried. They cost about a third of the in-transaction speed against 1 MiB requests; a bigger `packetSize` buys some back (4096: 245 ms against 290 ms for 10k rows). Widening only where no value changes keeps `executeMany()` sending what `query()` would. Per-row errors are what a caller needs to retry or report; throwing by default matches `query()`. Compile errors are told apart by the missing COUNT and 3621 or by the error (severity 15, 16816), since TranState is sticky (LIVE). **Dec 2026:** ASE 16.0 SP03 ends the session when a request's first row has a NULL numeric (#138): on 16.0 and later, a request that such a row leads describes those parameters as INTN and holds only the rows NULL there too (03 §2.4). A request of one row reports a compile error after binding (208, 257) as row 0's error: one `DONE(ERROR)` can't tell them apart | 03 §2.4, ARCHITECTURE "Public API", docs/benchmarks.md |
| D48 | Prepared statements (M9.1, `src/prepared.ts`, `src/sql/prepared.ts`, `src/protocol/requests/dynamic.ts`, `src/session/session.ts`, `src/session/statements.ts`): `conn.prepare(sql, { signal, timeoutMs })` sends DYNAMIC2 (DYNAMIC without WIDETABLE) PREPARE of `create proc <id> as <sql>`, built only by `encodeDynamicPrepare`, which writes the prefix itself and refuses an id that isn't an ASCII identifier; ids are `ase_node_s<n>`, `n` counting the session's prepares, never reused. `?` placeholders are kept for ASE to read, `:name` ones rewritten to `?` (both is `EPARAM`); the server's parameter count must match the driver's (`EPARAM` and a DEALLOC otherwise). The prepare's PARAMFMT gives `ps.parameters`, its first ROWFMT `ps.columns`. A refused prepare (208, a syntax error) rejects with its `ServerError`. **Since Dec 2026 (#139), one ASE won't precompile (7332: a `?` in a select list, `exec p ?`) resolves with a statement whose `precompiled` is `false` and that runs as `query()` each time, as jConnect does; and an untyped string for a placeholder the server inferred as numeric is sent as that type (#138), as the server won't convert it (257).** `ps.query(params)` / `ps.execute(params)` send EXEC with unnamed parameters encoded as a call's (BLOBs with their LOB usertypes) but numerics at any size (positional, LIVE), and leave the PARAMFMT out (status 0x09) when capability 104 (now in the canonical set) was granted and the statement's last execution, read to its end without an error or a cancel, sent the same format bytes. `ps.close()` sends DEALLOC (590 counts as done); the session forgets its statements when it closes; the pool deallocates a holder's statements on every release, whatever `onRelease`. Executions go through the connection's `forRequest()`, deallocation through its `owner()` (for a `transaction()`'s connection, the connection it was given for) | First, a refused prepare surfaced its error, so as not to hide why a statement ran slower; the review of Dec 2026 found that code written for JDBC or ODBC, or a generic prepare-then-execute layer, fails on SQL that SAP's drivers run, so the fallback came in, made visible by `precompiled`. jConnect's wire behaviour (prefix, unnamed params, suppressed format), checked against its capture; suppressing needs a format the server has for that statement (LIVE: per statement; a first suppressed EXEC is refused), so anything less than a clean previous execution sends it again. Prepared statements survive rollbacks (LIVE), so they don't belong to a transaction; a pool's next holder must not inherit them | 03 §4 |
| D49 | Docs (M10.1): the README is the user guide (absolute links, so it reads the same on GitHub, npm and the TypeDoc site); TypeDoc builds the API reference from `src/index.ts` and `src/debug.ts` with `treatWarningsAsErrors`, from its own package in `tools/typedoc/` (TypeDoc 0.28 supports TypeScript up to 6.0, the root type-checks with 7); `examples/*.mjs` import the package by name (Node resolves a package's own name to its `exports`), so they run against `dist/`, and `test/integration/examples.test.ts` builds first | the README is what users read first, wherever; an API reference that can't drift from the source; examples that can't rot | README, `typedoc.json`, `examples/` |
| D50 | Teardown isn't held by an unread execution (#91, option A). `close()` (and `await using`) first marks the session: a streamed execution no reader has taken (not iterated, no `rows()`, no `collect()`) that is paused for backpressure is cancelled at once through the usual attention path (bounded by `cancelTimeoutMs`), and one that would pause later is cancelled instead (`Session.abandonUnread()`); reading it then fails with `ECLOSED` "the connection was closed before this execution was read". An execution being read, however slowly, and a request that is running are waited for, as before: a reader that stops for good inside its loop holds the close, as a held connection holds `pool.end()`. `pool.end()` does the same for the connections behind `pool.execute()`, the pool's own requests (`ECLOSED` "the pool was ended before this execution was read"), also when `end()` comes between the hand-over and the send; a connection a caller holds is still waited for until released. `release()` of a pooled connection goes further (Dec 2026 bug hunt): while it drains, any execution that fills is cancelled, one being read included (`ECLOSED` "the connection was released before this execution was read"), since the holder has let go and an iterator dropped part-way, or an `execute()` left behind by a `withConnection()` callback that threw, otherwise lost the pool slot for good and hung `pool.end()` (LIVE). `close()` still waits for a reader | The logout queued behind a paused execution never got its turn, and its 2 s timer only started then, so `close()`, `pool.end()` and `await using` hung with an execution left unread after an error (LIVE, 16.0 and 15.7); an execution nobody has started reading by then never will be, while cutting one being read would break graceful shutdown that streams to the end (found by the review). Option B (a logout timer from the call) would cut short long, healthy requests that `close()` waits for | ARCHITECTURE "Session layer", "Pool"; D40, D41, D46 |
| D51 | A request's timeout measures the server, not the reader (#101, option 2). `timeoutMs` and `requestTimeoutMs` count from the send to the end of the response, but the clock (`src/session/deadline.ts`) stops while the transport is paused because a streamed execution's reader hasn't taken `highWaterMark` events, and goes on with the time left when reading resumes. A server that stalls before, between or after the pauses still runs it out. `signal: AbortSignal.timeout(ms)` is the deadline for the whole request, queueing and reading included. So the timeout no longer frees a connection held by an execution nobody reads, or whose reader stopped for good inside its loop (an HTTP handler whose client went away): the clock stays paused, and the connection and the requests behind it wait for `close()` or `pool.end()` (D50), or for that signal (found by the review) | Users set `requestTimeoutMs` to catch a hung server; counting the reader's time killed healthy streams read slowly (an export to a slow disk got `ETIMEOUT` and the connection paid for a cancel, LIVE 16.0). While paused, the server only waits on TCP, so that time says nothing about it. Documenting the old rule louder (option 1) left the common setting harmful | 03 §8, D40, D41 |
| D52 | Fixed-length padding is opt-in (`padFixedLength`, #139 L3). Set, the login asks for response capability 34 (NOSTRIPBLANKS), so the server pads a nullable char(n) with blanks, and the decoder pads a nullable binary(n) (VARBINARY or LONGBINARY of usertype 3) with zeros to the format's length, as jConnect does; nchar(n) and unichar(n) stay stripped, as in jConnect (LIVE). The server pads to n bytes of the session charset, so non-ASCII text from a server of another charset gets fewer blanks than a NOT NULL value (LIVE). Off by default | ASE stores a nullable char or binary as varchar or varbinary, isql and CT-Lib show it stripped, and the default shouldn't change what existing callers see; code ported from JDBC that compares fixed-width keys can turn it on | 02 §3.9, §3.10, §6 |
