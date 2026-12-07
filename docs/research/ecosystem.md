# Ecosystem, prior art, API design and toolchain

Research date: 2026-10-12. Scope: what already exists for SAP/Sybase ASE in
Node, what to borrow from tedious, what Beekeeper Studio (the likely first
consumer) needs, what the public API should look like, which toolchain to
use, and how to license the project and keep it clean.

Wire-protocol details are covered in `docs/protocol/` and
`docs/research/reference-clients.md`. This document only touches the protocol
where it shapes the API or the tooling.

## TL;DR: recommendations

| Topic | Recommendation |
|---|---|
| Prior art | No usable pure-JS TDS 5.0 driver exists. Every package with real users either spawns a JVM with jConnect, or loads native FreeTDS/ODBC. The one pure-TS attempt (`sybase-tds` 0.1.x) is a prototype that desyncs on errors and can't cancel, stream, use TLS or encrypt passwords. The niche is empty. |
| Architecture (from tedious) | Copy tedious's layers (socket, packet framer, message stream, push parser, token handlers, request). Also copy its synchronous "write chunk / read token" parser with a cheap not-enough-data signal and resumable readers for unbounded tokens (rows, TEXT/IMAGE). Don't copy its callback/EventEmitter API, its 4,000-line state-object connection, its option flags that change output shapes, or its dependency weight. |
| Public API | Promise-first. A low-level `Connection` that queues requests in order, an `execute()` that returns an async-iterable event stream with backpressure, a buffered `query()`, `cancel()` plus `AbortSignal`, typed column metadata, server messages as data, flat typed errors, and a small built-in `Pool`. No globals and no callbacks. |
| Beekeeper needs | Multiple result sets per batch, per-statement row counts, PRINT/info messages, rich column metadata (type, base table and column, nullability, identity), cancel that leaves the connection usable, streaming for exports, a dedicated connection per tab for transactions, a TLS pass-through (`ca/cert/key/rejectUnauthorized`), a custom socket hook for SSH tunnels, no default request timeout, and lossless type modes (string decimals and dates). |
| Node | `engines: ">=22.12"`. CI on 22, 24 and 26. Node 22 reaches end of life on 2027-04-30; raise the floor to 24 then. Beekeeper's Electron 44 ships Node 24.20. |
| Language/build | TypeScript 7 (native) for type checking. `isolatedDeclarations` and `erasableSyntaxOnly` on. Build with **tsdown** to dual ESM+CJS with `.d.mts`/`.d.cts`, checked by `publint` and `@arethetypeswrong/cli`. tsup is no longer maintained. |
| Tests | Vitest 5, with `unit` and `integration` projects. Feed parser fixtures in at every possible chunk split, run property tests with fast-check, and run integration tests against real ASE in Docker. |
| Lint/format | Biome 2 for format and lint. Add `oxlint --type-aware` in CI for the promise-safety rules if Biome's nursery rules aren't enough. typescript-eslint doesn't support TS 7 yet (it peers on `<6.1`). |
| CI | GitHub Actions. Unit tests on Linux, macOS and Windows. Integration tests on Linux, starting `mirror.gcr.io/blieusong/ase-server:latest` through `docker/docker-compose.yml` (`up --wait`). |
| Runtime deps | Zero. Built-in codecs cover utf8, iso_1 and ascii, plus UTF-16 for `uni*` types. Other legacy charsets (cp850, cp437, roman8, sjis…) go through a pluggable codec hook, with `iconv-lite` as an **optional** peer. |
| License | **Apache-2.0**, with a NOTICE file. MIT also works if no code is ever ported. Permissive sources (go-dblib, AdoNetCore.AseClient, thda/tds) may be ported with attribution. GPL/LGPL sources (FreeTDS, jTDS, the Wireshark dissector) and the spec copy are factual reference only. SAP binaries may be observed on the wire but never decompiled. |

---

## 1. Existing Node options for Sybase ASE

Data from `npm search`, `npm view` and
`api.npmjs.org/downloads/point/last-week` on 2026-10-12. Tarballs were
inspected where the approach wasn't obvious.

| Package | Approach | Latest / last publish | Downloads/wk | Main limitations |
|---|---|---|---|---|
| `sybase` (rodhoward/node-sybase) | Spawns `java -jar JavaSybaseLink.jar host port db user password` and talks JSON over stdin/stdout. Bundles `jconn3.jar` (SAP's jConnect) inside the npm tarball. | 1.2.3 / 2020-11 | ~1,500 | Needs a JVM. The password is visible on the process command line. No cancel, no streaming (whole result serialised to JSON), weak typing (dates formatted with a hard-coded `Z` suffix whether or not they're UTC), `JSONStream: "latest"` dependency. Redistributes SAP's proprietary jar. |
| `@soinlabs/sybase` (+ forks `nodejs-sybase`, `sybjet`) | Same Java-bridge design, modernised: `jconn4.jar`, HikariCP pool, `stream-json`. | 1.1.4 / 2025-07 | ~1,230 | Still a JVM child process, with the same typing, cancel and streaming gaps. Also ships SAP's jar. |
| `sybase-promised` | Promise wrapper over `sybase`. | 1.0.4 / 2019-05 | ~390 | Inherits everything above. |
| ~15 other forks (`sybase-ssl`, `sybase-ts`, `sybase-wrapper`, `@zakodium/sybase`, `ciapetro-sybase`, `sybase-conn-stream`, …) | Forks of the Java bridge. | 2019–2025 | 0–10 each | Abandoned. They show how much churn there has been, not alternatives. |
| `node-sybase` (kiwh77) | Small ORM layer over the Java bridge (`JSONStream`, `generic-pool`, `moment`). | 1.1.8 / 2019-12 | ~55 | Abandoned. |
| `drizzle-sybase` | Drizzle ORM dialect. Its own N-API addon statically links **FreeTDS db-lib**, with prebuilt `.node` files for linux x64/arm64, darwin x64/arm64 and win32 x64 in a 3.1 MB tarball. | 2.0.1 / 2026-09-30 | ~315 | Native code, engines `>=24`. Buffered results only (`rows: Record<string, unknown>[]`) and column types are just names. "Cancel" is a hard timeout that throws the connection away. No TLS options in its config. FreeTDS is LGPL, but the package is labelled MIT with no LGPL notice or relinking path, which is a compliance question for anyone redistributing it. Actively maintained, and evidence that people want a modern ASE client. |
| `odbc` (IBM node-odbc) | Generic N-API ODBC binding plus unixODBC plus a driver: SAP's ASE ODBC driver (from the SAP SDK, proprietary) or FreeTDS ODBC. | 2.6.0 / 2026-09 | ~213k (all databases) | Users must install and configure a system ODBC driver and DSN, and rebuild for each Electron ABI and platform. Metadata, types and cancel depend on the driver. Fine for servers, painful for a desktop app. |
| `jdbc` (node-java) + jConnect | Generic JDBC bridge via the `java` native module. | 0.7.6 / 2022 | ~4,400 (all databases) | JVM plus a native `java` addon. Unmaintained. |
| `sybase-tds` (leuphana) | **Pure TypeScript TDS 5.0**, "cleanroom from the spec", MIT. | 0.1.1 / 2026-05-11 (no activity since) | 0 | See below. |
| `tedious` / `mssql` / `msnodesqlv8` | MS-SQL only (TDS 7.x). tedious can't talk to ASE: different login, tokens and types. | — | 5.06M / 3.39M / 32k | Not applicable, but tedious is the architectural reference (§2). |
| `sqlanywhere` | SAP's native driver for **SQL Anywhere** (a different product). Beekeeper uses a fork of it. | 1.0.27 / 2022 | ~55 | Wrong product. Shown only to separate it from ASE. |

Downstream packages that depend on the Java bridge: `dbgate-plugin-sybase`
(DbGate, a Beekeeper competitor; its README says "Requirements: Java 11+"),
`@mayki-kicas/n8n-nodes-sybase` and `n8n-nodes-sybase` (n8n),
`@itentialopensource/adapter-db_sybase`. All three ecosystems would switch to
a pure-JS driver if one worked.

### The one pure-JS attempt: `sybase-tds` 0.1.1

Reviewed from the published `dist/` (TypeScript output). It proves the idea
works, but nobody could use it in production:

- It reads a **whole TDS message** (all packets up to end-of-message) into
  memory, then parses tokens. Nothing streams, so a large SELECT is held
  entirely in memory.
- `_collectResult()` **throws on the first error EED and leaves the rest of
  the response unread**. The next query on that connection then reads stale
  tokens, which desyncs the protocol.
- It keeps one `columns` array per call. With several result sets in a batch,
  the formats get overwritten and the rows from all sets end up in one array.
- Info messages and PRINT output are dropped. There's no return status, no
  cancel/ATTN, no timeouts, no TLS, no RSA password encryption (the login
  record carries the plaintext password), and nothing stops two concurrent
  `query()` calls from interleaving on one socket.
- The login-failure message is a hard-coded German string ("Login
  fehlgeschlagen").

**Conclusion:** no usable pure-JS TDS 5.0 implementation exists. The
ecosystem today means a JVM, native FreeTDS or ODBC, which is why a desktop
app like Beekeeper has no ASE support. `sybase-tds` is MIT, so reading it is
allowed, but there's nothing in it worth building on. The `drizzle-sybase`
author might be interested in swapping the native layer for this driver.

---

## 2. tedious as an architectural reference

Studied tedious 20.3.7. The TypeScript sources were recovered from the
`sourcesContent` of the published source maps into the scratchpad. There are
about 16.8k lines across 106 files, and `connection.ts` alone is 3,992 lines.
These are design notes only; no code is copied.

### 2.1 How it's put together

```
net.Socket ──► IncomingMessageStream (Transform)  ──► Message (PassThrough, one per TDS message)
                 └ packet framer: reads 8-byte header,         │
                   waits for `length` bytes, pushes payload    ▼
                   into the current Message; EOM ends it    token/stream-parser (push parser)
                                                               │  write(chunk) / read() → Token
OutgoingMessageStream (Duplex) ◄── Message ◄── payload            ▼
  └ splits payload into packetSize packets, sets EOM,      token/handler (Login7 / Request / Attention handlers)
    numbers packets                                            │
                                                               ▼
                                                     Connection state machine ──► Request (EventEmitter)
```

- **Framing is separate from parsing.** The framer turns packets into one
  continuous payload byte stream per message, so the token parser never sees
  packet boundaries. Tokens that span packets cost nothing extra. Copy this.
- **The token parser (v20 design) is synchronous and push-based.** You call
  `write(chunk)` to queue bytes and `read()` to get the next token, or
  `undefined` if more bytes are needed. Fixed-size and length-prefixed tokens
  use small `parse(buf, offset) → {value, offset}` functions. When a parser
  runs out of bytes it throws a `NotEnoughDataError`. That class deliberately
  does **not** extend `Error`, because capturing a stack trace on every short
  read is expensive. The error records how many bytes are needed, so the
  parser waits until that many have arrived instead of re-parsing a big token
  on every small chunk.
- **Unbounded tokens use resumable readers** (`TokenReader`). The ROW reader
  keeps the columns decoded so far, plus a sub-reader for a large value, so a
  huge row can arrive over many chunks without being re-decoded from the
  start. This matters a lot for TDS 5.0. `TDS_ROW` has no length prefix, and
  its TEXT/IMAGE values can be as large as `@@textsize` (which every client
  sets to 2 GB; see reference-clients.md). Copy this design. Ours will be
  simpler because TDS 5.0 has no PLP chunking.
- **Older tedious releases parsed in a more asynchronous style**
  (continuation callbacks, or awaiting more data in the middle of a token).
  The current code says plainly that it avoids re-parsing and re-copying.
  The lesson: stay synchronous within a chunk and only await between chunks.
- **Token handlers are separate classes per phase** (login, request,
  attention). It's a good idea: the same parser feeds different interpreters.

### 2.2 Connection state machine

- `Connection.prototype.STATE` holds objects (`CONNECTING`, `SENT_PRELOGIN`,
  `SENT_TLSSSLNEGOTIATION`, `SENT_LOGIN7_*`, `LOGGED_IN`,
  `SENT_CLIENT_REQUEST`, `SENT_ATTENTION`, `FINAL`, …), each with
  `enter/exit/events`. States start async IIFEs in `enter`, and cancellation
  correctness depends on **listener ordering**. The source comments describe
  "prepend this listener so it runs before…" and the races that were patched.
  This is the part to avoid.
- One request at a time: `makeRequest` rejects with `EINVALIDSTATE` unless
  the state is `LoggedIn`. **There's no request queue.** Callers have to
  serialise themselves or use mssql's pool. pg and mysql2 queue internally,
  and users expect that.
- Useful invariant, written down in tedious: *every client message (including
  ATTENTION) gets exactly one response message.* After a cancel, read the
  rest of the cancelled response, then exactly one more message containing
  the attention acknowledgement, and never more. TDS 5.0's ATTN and
  DONE(ATTN) handshake follows the same pattern. Write it down as an
  invariant and test it.

**For us:** each connection gets one explicit async "pump" loop that owns
the socket reader, a small `state` enum (`connecting | ready | busy |
cancelling | closing | closed`), a FIFO of pending requests, and the current
request as a plain async function. Cancellation is an `AbortSignal` that the
pump checks. There are no `enter/exit` hooks and no ordering-dependent
listeners.

### 2.3 Cancel and timeouts

- tedious has `connectTimeout` (15 s), `requestTimeout` (default **15 s**),
  `cancelTimeout` (5 s). The request timer is **cleared when the first
  response packet arrives**, so it only bounds time-to-first-byte. A slow
  streaming query is never timed out.
- When a cancel happens before the request has been fully written, tedious
  sets the TDS 7 IGNORE bit and ends the message. When it happens afterwards,
  tedious sends ATTENTION, drains, waits for the ack, and starts a cancel
  timer that destroys the socket if no ack arrives.
- Beekeeper overrides `requestTimeout: Infinity` because a GUI must not kill
  a user's 10-minute report after 15 s.

**For us:** no default request timeout. Per-request `timeoutMs` and
`signal`. A cancel sends ATTN, discards tokens until DONE with the ATTN
status, then resolves. If the ack doesn't arrive within `cancelTimeoutMs`,
destroy the connection and reject with `ECANCEL_TIMEOUT`. Cancelling a
request that's still queued just removes it from the queue, with no network
traffic.

### 2.4 Streaming and backpressure

- Rows reach the caller as `row` events. `request.pause()/resume()` pauses
  the token parser, which stops consuming the Message stream, whose `write()`
  then returns false, which pauses the framer, and eventually the socket.
  The chain works but was added late, and users have to know to call
  `pause()`.
- Beekeeper's `SqlServerCursor` sits on mssql's stream mode. It pushes rows
  into an array, calls `pause()` at `chunkSize`, and polls a flag with
  `waitFor()`. That's what you end up with when the driver has no pull-based
  API.

**For us:** an async iterator is the backpressure. Rows are decoded into a
small buffer. When the buffer goes over its high-water mark, the pump stops
reading the socket (`socket.pause()`), and `next()` resumes it. Breaking out
of a `for await` loop, or calling `return()`, triggers a cancel (ATTN). This
gives Beekeeper's cursor a one-line `read()`.

### 2.5 Data types

- Each type is a module (`int.ts`, `varchar.ts`, …) implementing a
  `DataType` interface: `id`, `name`, `declaration()`, `validate()`,
  `writeTypeInfo()`, `writeValue()`. Decoding lives in one big `switch` in
  `value-parser.ts`, for speed. Copy both ideas: a table of encoders on the
  parameter side, and a monomorphic `switch` decoder on the read side.
- Pain points: `money` decodes to a JS `number` (lossy), `bigint` to a
  `string`, and dates depend on a global `useUTC` flag. Several options
  change the *shape* of results (`useColumnNames`,
  `rowCollectionOnRequestCompletion`, `rowCollectionOnDone`,
  `camelCaseColumns`, `columnNameReplacer`). Each row allocates
  `{value, metadata}` per column.

**For us:** rows are plain arrays (or objects built once per row from a
precomputed key list) plus one shared `ColumnMetadata[]` per result set. A
few orthogonal type options (§4.3) with lossless choices available.

### 2.6 TLS

tedious runs TLS **inside** TDS PRELOGIN packets using a `DuplexPair`, which
is TDS 7-specific complexity. It also has a TDS 8 "strict" mode that does TLS
first. ASE's TLS is plain TLS on the socket before the TDS login, so the only
thing we need is `tls.connect({ socket, ...userTlsOptions })`. Don't copy
the PRELOGIN machinery. Do copy two small details: omit SNI when the host is
an IP address, and cap TLS fragments at the packet size.

### 2.7 Errors

`ConnectionError` and `RequestError` carry a `code` string (`ESOCKET`,
`ETIMEOUT`, `ECANCEL`, `ELOGIN`, `EINVALIDSTATE`, …), and server errors add
`number/state/class/serverName/procName/lineNumber`. Copy the code-string
idea and use `cause`. mssql wraps errors in `originalError` and
`precedingErrors`, and Beekeeper had to write `flattenErrorText()` to get a
readable message out. Keep errors flat. A server error should carry
**every** message from that request in `.messages`, and have a readable
`.message`.

### 2.8 Tests

- Unit tests (mocha, chai, sinon) feed hand-built buffers into token parsers.
  Integration tests need a real SQL Server configured through a config file.
  `mitm` intercepts sockets for connection-level tests. The tarball doesn't
  ship tests, so this is from package.json and the test layout.
- The build is Babel plus a separate `tsc` run for types, with
  `module.exports = X` appended for CJS interop. Avoid this; see §5.

### 2.9 Copy / avoid summary

| Copy (ideas) | Avoid |
|---|---|
| Packet framing separate from payload parsing | Callback plus EventEmitter public API (`new Request(sql, cb)`, `execSql`, `row` / `done` / `doneInProc` / `doneProc` events) |
| Synchronous push parser with a cheap not-enough-data signal and `bytesNeeded` | One giant `connection.ts` with state objects, async IIFEs and listener-order-dependent cancel |
| Resumable readers for ROW and large values | No request queue (`EINVALIDSTATE`) |
| Per-phase token handlers | Option flags that change result shape |
| Explicit cancel timer that falls back to destroying the socket | 15 s default request timeout that only bounds first byte |
| Type registry for parameter encoding, `switch` for decoding | Lossy types (money as float) and global `useUTC` |
| Error `code` strings plus server fields | Nested `originalError` chains |
| Debug hooks for packet, token and payload tracing | Heavy runtime deps (`@azure/*`, `@js-joda/core`, `bl`, `native-duplexpair`, `iconv-lite`, `js-md4`) |
| Fake-socket tests | Babel build with a separate types build and `module.exports` hacks |

---

## 3. What Beekeeper Studio needs

Sparse clone at `/home/user/refs/beekeeper-studio` (HEAD of the default
branch, 2026-10-12): `apps/studio/src/lib/db`,
`apps/studio/src-commercial/backend/lib/db`, `apps/studio/src/shared/lib/dialects`.

### 3.1 How Beekeeper wraps drivers

- Every database has a client class extending `BasicDatabaseClient<RawResult>`
  (`src/lib/db/clients/BasicDatabaseClient.ts`) that implements
  `IBasicDatabaseClient` (`src/lib/db/types.ts`). There are about 60 methods:
  metadata listing, DDL generation, data editing, import/export, and
  transactions.
- **Knex is used as a SQL builder only.** For example, the SQL Anywhere
  client does `knexlib({ client: 'mssql' })` without a connection. Queries
  run through the driver directly. **A Knex dialect isn't a prerequisite for
  Beekeeper.**
- Each statement is split client-side with `sql-query-identifier` (dialect
  `mssql` for T-SQL-like databases) and executed one at a time. BEGIN,
  COMMIT and ROLLBACK are intercepted and mapped to per-tab reserved
  connections.
- The database list is per-server, and **each database gets its own client
  and connection**. So the driver must support a `database` connect option
  (implemented as `use <db>` after login, as jConnect does).
- SSH tunnels are made by Beekeeper itself, which rewrites host and port to a
  local forward. The driver only needs host and port. A custom socket factory
  would also allow in-process tunnels later.
- Newer database clients (SQL Anywhere, Oracle, Snowflake, …) live in
  `src-commercial/`, which is under a commercial license. The rest of the
  repo is GPLv3. **An ASE client would probably be commercial-edition code,
  so the driver must be permissively licensed.** That rules out an
  LGPL-encumbered native FreeTDS bundle in practice.
- The build bundles the Electron main and utility processes with esbuild
  (CJS output for `platform: 'node'`). Native drivers (`sqlanywhere`,
  `oracledb`, `msnodesqlv8`, …) are listed as externals and rebuilt per
  platform. A pure-TS driver can be bundled. **Integration tests run on
  Jest 29 with testcontainers.** Jest 29 can't `require()` an ESM-only
  package without transform configuration, which is one reason to also ship
  CJS (§5).

### 3.2 What Beekeeper does with its SQL Server driver (mssql over tedious)

| Beekeeper need | How it's done today with mssql | What our driver should provide |
|---|---|---|
| Run a user query, cancellable | `query()` returns `{ execute(), cancel() }`. `cancel()` calls `request.cancel()`, and the `ECANCEL` code is mapped to `CANCELED_BY_USER`. | `execute(sql, { signal })` or `cancel()`. Rejects with `code: 'ECANCEL'`, and the connection stays usable. |
| Several result sets per batch | `data.recordsets` (mssql). Beekeeper **sums** mssql's per-statement `rowsAffected` into one number. | `resultSets[]` plus **per-statement** row counts from each DONE. |
| Column metadata | Only `name` is used. Each field gets the id `c${idx}` because rows come back in `arrayRowMode`. | `rowMode: 'array'` plus `ColumnMetadata` (name, type, length/precision/scale, nullable, identity, base table/column/schema/db when the server sends wide row formats). |
| Editable result grids | `getResultEditData()` re-parses the SQL to map fields to table columns and looks up PKs. | Base table and column metadata (ROWFMT2) would let Beekeeper skip most of that guessing. |
| Streaming export / large tables | `SqlServerCursor` built from `request.stream = true`, row events, `pause()/resume()` and polling. | An async iterator with backpressure. `return()` cancels. |
| Transactions per tab | `reserveConnection(tabId)` gets a dedicated connection. BEGIN/COMMIT/ROLLBACK run on it, with a max-reserved limit. | `pool.acquire()` returns a connection for exclusive use, plus `inTransaction` from the DONE status bits so the UI can warn. |
| Pool | mssql `ConnectionPool({ pool: { max } })`. | `createPool({ max, idleTimeoutMs, acquireTimeoutMs })`. |
| SSL | `ssl`, `sslCaFile`, `sslCertFile`, `sslKeyFile`, `sslRejectUnauthorized`. A comment complains that mssql *inverts* `trustServerCertificate`. | `tls: true | tls.ConnectionOptions`, passed straight through with Node's semantics (`rejectUnauthorized`, `ca`, `cert`, `key`, `servername`). |
| Timeouts | `requestTimeout: Infinity`, connection timeout from config. | Default request timeout of none. Connect timeout. Cancel timeout. |
| Messages/PRINT | **Not shown today.** `NgQueryResult.output` exists but the SQL Server client never fills it. | Messages are part of every result (`messages[]`) and are also streamed as events. A GUI can then add a "Messages" tab. |
| Error UX | Hints for self-signed certificates and similar, using `flattenErrorText`. | Flat errors with `code`, `number`, `severity`, `state`, `procedure`, `line`, and `cause` for TLS errors. |
| Version string | `select @@version`. | `connection.serverInfo` (from LOGINACK) plus `@@version` through a query. |
| App name | `appName: 'beekeeperstudio'`. | `appName` in the login record (it shows up in `sysprocesses.program_name`). |

### 3.3 Driver capabilities a GUI consumer needs (concrete list)

**Connection and session**
1. Host and port, user and password, optional `database` (sent as `use`
   after login). `appName`, `clientHostName`, `clientProcessId`, `language`, requested client
   `charset`.
2. TLS (`tls.ConnectionOptions` pass-through). RSA password encryption when
   the server demands it (`net password encryption reqd`). Both are off in
   the CI image and need a CI variant (§5.6).
3. A `connectTimeoutMs`, an `AbortSignal` that also cancels a connect in
   progress, and TCP keepalive.
4. A post-login setup with sensible defaults that can be overridden.
   `set textsize 2147483647` is essential: the ASE default is 32 KB, and
   isql on the test server reports `@@textsize = 32768`. Make
   `quoted_identifier` configurable (Beekeeper wants it on) and chained mode
   explicit.
5. Live session state: current database (from ENVCHANGE), charset,
   negotiated packet size, `spid`, server name and version, and
   `inTransaction`.
6. Custom transport hook (`socket: () => Promise<Duplex>`).

**Execution**
7. Language batches with several statements, returning **all** result sets
   in order. ASE system procedures such as `sp_help` return several sets.
8. Per-statement DONE info: row count when present, the `more` flag, the
   in-transaction flag, and the statement index.
9. Server messages (EED/INFO) as data: number, severity, state, procedure,
   line, server name, SQLSTATE if present. Include login-time messages such
   as 5701 "Changed database context" and 5704 "Changed client character
   set", so a GUI can filter them. PRINT output is a message.
10. Errors in the middle of a batch must not desync the connection. Drain to
    the final DONE, then reject (or report, as configured) with every
    message attached.
11. Return status and output parameters for RPCs.
12. Parameterised statements (`?` or `@name`) so a GUI can do safe edits.
    Beekeeper generates literal SQL today, so this matters more for library
    users than for Beekeeper.
13. Cancel (ATTN) that returns the connection to `ready`, a per-request
    timeout, and queued requests that can be aborted without network
    traffic.
14. Streaming rows with backpressure, and early exit that cancels.
15. Requests on a connection queue in FIFO order, so one connection can be
    shared safely between metadata calls.

**Types**
16. Every ASE type decodes. The lossless options a grid needs: decimals and
    money as strings, bigint/ubigint as `bigint`, `bigdatetime`/`bigtime`
    keeping microseconds (string mode), binary data as `Uint8Array`.
    `timestamp` (varbinary with usertype 80) should be identifiable through
    `userType`.
17. Charset handling. Both ASE images tested here have only `ascii_8, iso_1,
    cp850, cp437, roman8, mac` in `syscharsets` (no utf8 *server* charset),
    **but a client that asks for `utf8` at login still gets server-side
    conversion**. Verified on the wire: with isql `-Jutf8`, `select
    char(233)` comes back as `C3 A9` in the ROW token, and `@@client_csname`
    is `utf8` (ASE's Unicode conversion doesn't need utf8 loaded as a server
    charset). So request utf8 by default. Client-side transcoding is only a
    fallback for servers that refuse it.

**Pool**
18. Acquire and release with timeouts, max size and idle eviction. An
    acquired connection can be held for a whole editor tab. `onRelease`
    rolls back an open transaction. TDS 5.0 has no TDS 7-style "reset
    connection" flag, so document what can't be reset (temp tables, `set`
    options).

**Nice to have later**
19. Server-side cursors (TDS cursor tokens) for scrollable paging. Bulk copy
    for fast imports. A parser for `interfaces`/`sql.ini` files (the npm
    package `sybase-interfaces-loader` shows people want one). A
    `splitBatches()` helper for isql-style `go` separators.

### 3.4 Sybase-specific bits already in Beekeeper

- **No ASE support exists.** `grep -i sybase` over the checked-out DB code
  finds nothing. GitHub code search over the repo finds only
  `docker-compose.yml`, which runs `jaschweder/sybase`, a **SQL Anywhere**
  image used for the commercial SQL Anywhere client.
- The **SQL Anywhere client** (`src-commercial/backend/lib/db/clients/anywhere.ts`)
  is the nearest relative and probably the template for an ASE client. It
  wraps a forked native `sqlanywhere` module in a hand-written pool. Cancel
  works by **disconnecting and dropping the connection** ("only way to
  cancel a query is to just force a disconnect"). Rollback even calls
  `commit()` by mistake (`SqlAnywherePool.ts`). The dialect
  (`shared/lib/dialects/anywhere.ts`) reuses T-SQL bracket quoting and
  `dialect = 'mssql'` for statement identification. An ASE client would
  start from that template and get real cancel and streaming from our
  driver.

### 3.5 ASE gotchas a consumer will hit

Each was checked against the CI image (ASE 16.0 SP03 PL02) with `isql`.

- **`;` is not a statement separator.** `select 1 as a; select 2 as b`
  fails with `Msg 102 Incorrect syntax near ';'`. Writing the two statements
  with only whitespace between them works and returns two result sets.
  Beekeeper code that joins generated statements with `";"` (for example
  `alterIndexSql`, `alterRelationSql`) needs an ASE override. Any Knex output
  with `;` needs the same.
- **Pagination:** `TOP n` works, and so does `... order by x rows limit n
  offset m`. ANSI `OFFSET … FETCH` and bare `LIMIT` don't (Msg 102). Knex's
  mssql builder emits `OFFSET … FETCH` when there's an offset, so Beekeeper
  needs ASE-specific `selectTopSql`. `rows limit` should be checked on
  SP02 and earlier; the DataGrip image is SP02 PL02.
- The default `@@textsize` is 32768, so TEXT/IMAGE values are silently
  truncated unless the client sets a larger textsize.
- PRINT output arrives as a message, not a result set.
- There's no `OUTPUT`/`RETURNING`. Use `@@identity` or `select
  @@identity`. drizzle-sybase also notes there's no multi-row `VALUES`.

---

## 4. Other consumers and the public API

### 4.1 Query builders and ORMs

| Tool (version) | ASE support today | Integration path |
|---|---|---|
| **Knex** 3.3.0 | None. Built-in dialects are pg, mysql, mssql (tedious), sqlite, oracle, cockroach, redshift. | Pass a custom client class (`knex({ client: AseClient })`) that subclasses Knex's mssql client. Override driver acquisition, `_query`, `_stream` and `processResponse`. In the query compiler, override pagination (`top` / `rows limit … offset`), returning (`@@identity`), batch insert (no multi-row VALUES) and statement joining (no `;`). The schema compiler needs ASE DDL. Medium effort. Ship it as a separate package (`knex-sybase-ase`) once the driver is stable. Beekeeper itself only needs builder overrides. |
| **Kysely** 0.29.6 | None. The built-in `MssqlDialect` runs on tedious and tarn. | A `Dialect` is four small factories (adapter, driver, query compiler, introspector). The driver needs `executeQuery()` and optionally `streamQuery()`, which map one-to-one onto our `query()` and `execute()`. Subclass `MssqlQueryCompiler` for the T-SQL differences. **Best first ORM-ish integration:** small surface and type-safe users. |
| **Drizzle** | `drizzle-sybase` (third party, native FreeTDS). | Talk to its author about a driver-agnostic session that can run on our driver. |
| **TypeORM** 1.1.2 | None. Its "SAP" driver is HANA, not ASE. | Possible but large (driver plus query runner plus schema builder). Leave it to the community. |
| **Sequelize** 6.37 / 7 alpha | None. v7 adds Db2, IBM i and Oracle, not ASE. | Same as TypeORM. |
| **Prisma** | None. Its adapters cover pg, mysql, sqlite and mssql. | Not realistic. |

Design implication: the driver should expose exactly what dialect authors
need. That means a promise `query()` returning `{ rows, rowCount/rowCounts,
columns }`, an async-iterable stream, explicit connection checkout for
transactions, and a stable error `code` and `number` for retry and
constraint mapping (for example 2601/2627 duplicate key, 547 constraint,
1205 deadlock).

### 4.2 A low-level `Connection` versus an mssql-style high-level API

mssql's high level is a global pool, a `Request` builder (`.input()`,
`.output()`) and a `Transaction` object. It gives ergonomics on top of
tedious's events, but it also has a global singleton, two ways to do
everything, and nested errors. Recommendation: **one package, two layers, no
globals.**

- **Layer 1, `Connection`:** a single session. Requests queue in FIFO order.
  Every request is either buffered (`query`) or streamed (`execute`). Cancel
  works through `AbortSignal` or `cancel()`.
- **Layer 2, `Pool`:** has the same `query`/`execute` methods (borrow, run,
  release), plus `acquire()`, `withConnection()` and `transaction()`.
- Helpers include a `sql` tagged template that builds parameterised
  statements, and `Symbol.asyncDispose` (`await using conn = await
  connect(...)`).
- Diagnostics go through `node:diagnostics_channel` (`sybase-ase:query:*`,
  `sybase-ase:packet`), so OpenTelemetry and debug logging cost nothing when
  unused. Don't add a `debug` dependency.

### 4.3 TypeScript sketch of the main interfaces

```ts
import type { Duplex } from 'node:stream';
import type { ConnectionOptions as TlsConnectionOptions } from 'node:tls';

// ---------- options ----------
export interface TypeOptions {
  bigint?: 'bigint' | 'string' | 'number';   // default 'bigint'
  decimal?: 'string' | 'number';             // decimal/numeric/money; default 'string' (lossless)
  dateTime?: 'date' | 'string';              // 'string' keeps bigdatetime µs and server wall-clock exactly
  timeZone?: 'utc' | 'local';                // how naive ASE datetimes map to Date; default 'utc'
}

export interface ConnectOptions {
  host: string;
  port?: number;                              // default 5000
  user: string;
  password?: string;
  database?: string;                          // `use` after login
  appName?: string;
  clientHostName?: string;
  clientProcessId?: string;                   // sysprocesses.hostprocess (#95)
  language?: string;
  charset?: string;                           // requested client charset; falls back to server's
  codec?: Codec;                              // for charsets without a built-in codec (§5.7)
  packetSize?: number;                        // requested; server may override (ENVCHANGE)
  tls?: boolean | TlsConnectionOptions;       // passed to tls.connect as-is
  passwordEncryption?: 'auto' | 'require' | 'disable';
  connectTimeoutMs?: number;                  // default 15_000
  requestTimeoutMs?: number;                  // default 0 = none
  cancelTimeoutMs?: number;                   // default 5_000, then the socket is destroyed
  textSize?: number;                          // `set textsize`; default 2_147_483_647
  session?: { quotedIdentifier?: boolean; chained?: boolean; init?: string };
  rowMode?: 'object' | 'array';               // default 'object'
  types?: TypeOptions;
  keepAlive?: boolean | { initialDelayMs: number };
  socket?: (opts: { host: string; port: number; signal: AbortSignal }) => Promise<Duplex>;
  signal?: AbortSignal;
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  rowMode?: 'object' | 'array';
  types?: TypeOptions;
  highWaterMark?: number;                     // rows buffered before the socket is paused
}

// ---------- results ----------
export interface ColumnMetadata {
  readonly index: number;
  readonly name: string;                      // label as returned
  readonly type: AseTypeName;                 // 'int' | 'varchar' | 'univarchar' | 'datetime' | 'bigdatetime' | 'decimal' | ...
  readonly wireType: number;                  // raw TDS datatype id
  readonly userType: number;                  // distinguishes timestamp, sysname, nchar, ...
  readonly length?: number;
  readonly precision?: number;
  readonly scale?: number;
  readonly nullable: boolean;
  readonly identity: boolean;
  readonly updatable: boolean;
  readonly hidden: boolean;                   // e.g. key columns added for browse mode
  readonly catalog?: string;                  // present with wide row formats
  readonly schema?: string;
  readonly table?: string;
  readonly baseColumn?: string;
}

export interface ServerMessage {
  readonly number: number;
  readonly severity: number;                  // > 10 = error
  readonly state: number;
  readonly message: string;
  readonly server?: string;
  readonly procedure?: string;
  readonly line: number;
  readonly sqlState?: string;
}

export type Row = Record<string, unknown>;

export interface ResultSet<R = Row> {
  readonly columns: readonly ColumnMetadata[];
  readonly rows: R[];
}

export interface QueryResult<R = Row> {
  readonly resultSets: ResultSet<R>[];
  readonly rows: R[];                         // = resultSets[0]?.rows ?? []
  readonly rowCounts: number[];               // one entry per statement DONE that carried a count
  readonly messages: ServerMessage[];
  readonly returnStatus?: number;
  readonly outputParams?: Record<string, unknown>;
}

export type ResultEvent<R = Row> =
  | { kind: 'columns'; resultSet: number; columns: readonly ColumnMetadata[] }
  | { kind: 'row'; resultSet: number; row: R }
  | { kind: 'done'; statement: number; rowCount?: number; more: boolean; inTransaction: boolean }
  | { kind: 'message'; message: ServerMessage }
  | { kind: 'returnStatus'; value: number }
  | { kind: 'outputParams'; values: Record<string, unknown> };

/** Single-consumer stream. Breaking out of `for await` cancels the request (ATTN). */
export interface Execution<R = Row> extends AsyncIterable<ResultEvent<R>> {
  rows(): AsyncIterable<R>;                   // rows of every result set, messages collected
  collect(): Promise<QueryResult<R>>;
  cancel(): Promise<void>;
}

// ---------- parameters ----------
export interface TypedParam {
  type: AseTypeName; value: unknown;
  length?: number; precision?: number; scale?: number; output?: boolean;
}
export type Params = readonly unknown[] | Readonly<Record<string, unknown | TypedParam>>;
export declare function sql(strings: TemplateStringsArray, ...values: unknown[]): Statement;

// ---------- connection ----------
export interface Connection extends AsyncDisposable {
  readonly state: 'ready' | 'busy' | 'cancelling' | 'closing' | 'closed';
  readonly spid: number;
  readonly serverInfo: { readonly name: string; readonly version: string; readonly tdsVersion: string };
  readonly database: string;                  // tracked via ENVCHANGE
  readonly charset: string;
  readonly packetSize: number;
  readonly inTransaction: boolean;

  query<R = Row>(sql: string | Statement, params?: Params, opts?: RequestOptions): Promise<QueryResult<R>>;
  execute<R = Row>(sql: string | Statement, params?: Params, opts?: RequestOptions): Execution<R>;
  callProcedure<R = Row>(name: string, params?: Params, opts?: RequestOptions): Promise<QueryResult<R>>;
  prepare(sql: string, opts?: { paramTypes?: AseTypeName[] }): Promise<PreparedStatement>;
  transaction<T>(fn: (conn: Connection) => Promise<T>, opts?: { isolationLevel?: 0 | 1 | 2 | 3 }): Promise<T>;
  cancel(): Promise<void>;                    // cancels the in-flight request, if any
  ping(opts?: { signal?: AbortSignal }): Promise<void>;
  close(): Promise<void>;                     // graceful LOGOUT; waits for queue
  destroy(reason?: Error): void;              // immediate
  on(event: 'message', fn: (m: ServerMessage) => void): this;   // messages outside a request
  on(event: 'close', fn: (err?: AseError) => void): this;
}

export interface PreparedStatement extends AsyncDisposable {
  execute<R = Row>(params?: Params, opts?: RequestOptions): Execution<R>;
  query<R = Row>(params?: Params, opts?: RequestOptions): Promise<QueryResult<R>>;
  close(): Promise<void>;
}

export declare function connect(opts: ConnectOptions): Promise<Connection>;

// ---------- pool ----------
export interface PoolOptions extends ConnectOptions {
  max?: number; min?: number;
  idleTimeoutMs?: number; acquireTimeoutMs?: number; maxLifetimeMs?: number;
  validate?: 'never' | 'onAcquire';
  onRelease?: 'rollback' | 'none' | ((c: Connection) => Promise<void>);
}
export interface PooledConnection extends Connection { release(): Promise<void>; }
export interface Pool extends AsyncDisposable {
  query: Connection['query'];
  execute: Connection['execute'];
  acquire(opts?: { signal?: AbortSignal }): Promise<PooledConnection>;
  withConnection<T>(fn: (c: Connection) => Promise<T>): Promise<T>;
  transaction<T>(fn: (c: Connection) => Promise<T>): Promise<T>;
  readonly stats: { total: number; idle: number; busy: number; pending: number };
  end(): Promise<void>;
}
export declare function createPool(opts: PoolOptions): Pool;

// ---------- errors ----------
export type AseErrorCode =
  | 'ECONNECT' | 'ETLS' | 'ELOGIN' | 'ETIMEOUT' | 'ECANCEL' | 'ECANCEL_TIMEOUT'
  | 'ESOCKET' | 'ECLOSED' | 'EPROTOCOL' | 'ECHARSET' | 'EPARAM' | 'ESERVER' | 'EPOOL_TIMEOUT';
export declare class AseError extends Error { readonly code: AseErrorCode; }
export declare class ServerError extends AseError {
  readonly number: number; readonly severity: number; readonly state: number;
  readonly procedure?: string; readonly line: number; readonly server?: string;
  readonly messages: readonly ServerMessage[];      // everything the request produced
}
export declare function isAseError(e: unknown): e is AseError;  // brand check; safe across ESM/CJS copies

// ---------- charset hook ----------
export interface Codec { encode(s: string): Uint8Array; decode(b: Uint8Array): string; }
```

Usage the way Beekeeper would use it:

```ts
const pool = createPool({ host, port, user, password, database, appName: 'beekeeperstudio',
                          tls: ssl ? { ca, cert, key, rejectUnauthorized } : undefined,
                          rowMode: 'array', types: { decimal: 'string', dateTime: 'string' } });

// user query tab with cancel
const ac = new AbortController();
const result = await pool.query(text, undefined, { signal: ac.signal });   // ac.abort() -> ECANCEL
// result.resultSets[i].columns / .rows, result.rowCounts, result.messages

// export cursor
await using conn = await pool.acquire();
for await (const ev of conn.execute('select * from big_table', undefined, { highWaterMark: 500 })) {
  if (ev.kind === 'row') writer.write(ev.row);
}
```

Behaviours worth fixing in the contract:

- In `query()`, a server error with severity above 10 **rejects** with a
  `ServerError` whose `messages` and partial results (`error.partial`) are
  kept, but only after the response has been drained to its final DONE.
- In `execute()`, error messages arrive as `message` events, and the
  iterator throws at the end. An `errors: 'throw' | 'report'` option could
  let GUIs keep later result sets after an earlier statement fails.
- In object row mode, duplicate column names (`select a.id, b.id`) mean the
  later value wins. This is why GUIs should use `'array'`.

---

## 5. Toolchain (late 2026)

Versions were checked with `npm view` on 2026-10-12.

### 5.1 Node version

The Node release schedule as of today:

| Line | LTS window | End of life |
|---|---|---|
| Node 22 | maintenance | 2027-04-30 |
| Node 24 | active LTS, moves to maintenance 2026-10-20 | 2028-04 |
| Node 26 | becomes LTS 2026-10-28 | 2029-04 |

Node 20 reached end of life on 2026-04-30.

- **`engines.node: ">=22.12"`.** Node 22.12 is where `require(esm)` is
  unflagged. It also has `Symbol.asyncDispose`, `Promise.withResolvers` and
  `AbortSignal.any`. Type stripping, which lets Node run `.ts` scripts
  directly, is unflagged from 22.18 on, which is enough for dev tooling.
  tedious 20 and testcontainers 12 already need Node 22 or later, and
  drizzle-sybase needs 24 or later.
- Beekeeper ships Electron 44.3.0, which bundles **Node 24.20**, and its
  `.nvmrc` is v24.21.0. There's no conflict.
- CI matrix: 22, 24 and 26. Drop 22 after April 2027.

### 5.2 TypeScript

- **TypeScript 7.0.2** (the native Go compiler, released 2026-07-08) is
  `latest`. Use it for type checking (`tsc --noEmit` runs about 10 times
  faster). `@types/node` should match the minimum runtime (`^22`), not the
  latest (26.x).
- Suggested `tsconfig.json`:

```jsonc
{
  "compilerOptions": {
    "target": "es2024", "lib": ["es2024"],
    "module": "nodenext", "moduleResolution": "nodenext",
    "types": ["node"],
    "strict": true,
    "exactOptionalPropertyTypes": true,
    "noUncheckedIndexedAccess": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "isolatedDeclarations": true,   // fast, deterministic .d.ts via oxc in tsdown
    "erasableSyntaxOnly": true,     // no enums/namespaces/param-properties: use `as const` tables for protocol constants
    "declaration": true, "sourceMap": true,
    "skipLibCheck": true,
    "noEmit": true                  // tsdown emits; tsc only type-checks
  },
  "include": ["src", "test"]
}
```

- `erasableSyntaxOnly` lets Node run any `src/**/*.ts` script directly. That
  helps protocol spikes and capture tools. It also pushes protocol constants
  toward `as const` objects, which tree-shake well.

### 5.3 Build and publishing

- Use **tsdown 0.23** (Rolldown-based). Its peer dependencies allow TS
  5/6/7, it builds `.d.ts` with isolated declarations, and it has built-in
  `publint` and `attw` checks. **tsup is unmaintained**; its README points
  to tsdown. Plain `tsc` would also work, but dual output with correct
  `.d.cts` needs two builds plus extension rewriting.
- Output: **dual ESM and CJS.**

```jsonc
{
  "type": "module",
  "exports": {
    ".": {
      "import": { "types": "./dist/index.d.mts", "default": "./dist/index.mjs" },
      "require": { "types": "./dist/index.d.cts", "default": "./dist/index.cjs" }
    },
    "./package.json": "./package.json"
  },
  "main": "./dist/index.cjs",
  "types": "./dist/index.d.cts",
  "files": ["dist"],
  "sideEffects": false,
  "engines": { "node": ">=22.12" }
}
```

  Why dual and not ESM-only? Beekeeper's integration tests run on Jest 29
  (CJS), and plenty of server code still uses `require`. `require(esm)`
  would handle Node itself but not Jest. Revisit going ESM-only when Node 22
  reaches end of life.
- **Dual-package hazard:** keep no module-level mutable state. Make error
  checks work across copies (`isAseError()` and `static [Symbol.hasInstance]`
  using a `Symbol.for` brand) so `instanceof` doesn't break if both builds
  get loaded.
- Releases: Changesets (`@changesets/cli` 3.x) for versions and changelog.
  Publish through **npm trusted publishing (GitHub OIDC) with provenance**,
  so there's no long-lived npm token. drizzle-sybase already publishes this
  way.

### 5.4 Test runner: Vitest 5 over `node:test`

**Vitest 5.0.4** needs Node `^22.12 || ^24 || >=26`. It provides:
- `projects` to split `unit` (default, no network) from `integration`
  (needs `ASE_HOST`).
- Snapshots for decoded token streams, fake timers for timeout and
  cancel-timer tests, built-in v8 coverage, and `bench` for parser
  throughput.

`node:test` has no dependencies and can now run `.ts` files directly. But
its mocking, snapshots and coverage are still weaker, and this project lives
on fixture and snapshot tests. Use Vitest, and keep tests free of
Vitest-only magic so moving later stays cheap.

Test strategy:
1. **Fixture tests:** hex or JSONL captures of real traffic from
   `tools/capture-reference.sh` (isql, jConnect, jTDS) are fed to the parser.
   Every fixture is replayed **split at every byte offset** and with random
   chunking, and must produce the same token sequence. This catches every
   "token split across chunks/packets" bug.
2. **Property and fuzz tests** (`fast-check` 4.10): encode/decode round
   trips for decimal, money, datetime/bigdatetime and charset codecs. Random
   bytes must produce a `EPROTOCOL` error and never hang, crash or allocate
   wildly.
3. **Fake server:** a small scriptable TDS 5.0 responder on a `Duplex` pair,
   for fault injection (drop mid-row, delay ATTN ack, never ack, bad
   lengths) and for cancel and queue state tests without Docker.
4. **Integration** against real ASE: all types, multiple result sets,
   errors in the middle of a batch, cancel at each phase, TLS, password
   encryption, charsets, and pool behaviour.
5. **Benchmarks** (`vitest bench`): rows/s and MB/s for wide and narrow
   result sets. Watch for regressions.

### 5.5 Lint and format

- **Biome 2.5** is one native binary that does lint and format with almost
  no config. Turn on its nursery rules `noFloatingPromises`,
  `noMisusedPromises` and `useExhaustiveSwitchCases`. They matter for a
  promise-heavy driver with exhaustive token switches. They're still in the
  nursery group, so expect gaps.
- If those gaps matter, add **`oxlint --type-aware`** (with
  `oxlint-tsgolint`, which uses the TS 7 checker) as a CI-only step for the
  promise rules.
- **Not ESLint plus typescript-eslint for now.** typescript-eslint 8.71
  peers on `typescript <6.1`, so typed linting would mean pinning TS 6
  alongside TS 7. Revisit when it supports TS 7.

### 5.6 CI (GitHub Actions)

- **`check`** (ubuntu, Node 24): `biome ci`, `tsc --noEmit`, `tsdown` (with
  publint and attw).
- **`unit`**: matrix of Node {22, 24, 26} × {ubuntu, macos, windows}.
  Windows matters because Beekeeper ships there, even though the driver
  itself is pure TS.
- **`integration`** (ubuntu only, since hosted macOS and Windows runners
  can't run Linux containers): Node {22, 24}.
- Pin actions by SHA. `actions/checkout` and `actions/setup-node` are both
  on major v7.

```yaml
integration:
  runs-on: ubuntu-latest
  timeout-minutes: 20
  strategy: { matrix: { node: [22, 24] } }
  env:
    ASE_IMAGE: mirror.gcr.io/blieusong/ase-server:latest   # Docker Hub rate-limits anonymous pulls
    ASE_HOST: 127.0.0.1
    ASE_PORT: "5000"
  steps:
    - uses: actions/checkout@v7
    - uses: actions/setup-node@v7
      with: { node-version: "${{ matrix.node }}", cache: npm }
    - name: Start ASE (retries pull; compose waits on the healthcheck)
      run: |
        for i in 1 2 3; do docker pull "$ASE_IMAGE" && break; sleep 15; done
        docker compose -f docker/docker-compose.yml up -d --wait --wait-timeout 300
    - run: npm ci
    - run: npx vitest run --project integration
    - if: failure()
      run: docker compose -f docker/docker-compose.yml logs --tail=300
```

Notes on the image:
- `blieusong/ase-server` is ASE 16.0 SP03 PL02 Express, server `DB_TEST`,
  `sa`/`sybase`, iso_1, 2 KB pages, about 860 MB uncompressed.
- It has **no entrypoint** (`Cmd ["bash"]`). `/home/sybase/bin/entrypoint.sh`
  unpacks the databases on first boot, starts ASE, then runs `tail -f` on
  the log, which is why it needs `--entrypoint …` and `-t`. In
  `docker run -t`, the `-t` is Docker's TTY flag, not an argument to the
  script.
- The repo's `docker/docker-compose.yml`, written in parallel, already wraps
  this with a custom entrypoint that creates a test login and database plus
  a ready-file healthcheck. CI should use it instead of a bare service
  container.
- If a `services:` block is preferred, put `--entrypoint
  /home/sybase/bin/entrypoint.sh -t` plus `--health-cmd` in `options`.
  Service containers can't take command arguments.
- The second image, `datagrip/sybase:16.0`, is ASE 16.0 SP02 PL02,
  `sa`/`myPassword`, and **3.3 GB compressed**. It's useful for an
  occasional older-version job. `datagrip/sybase:15.7` (about 740 MB) would
  cover ASE 15.7, but it hasn't been tested yet.
- Both images have **SSL disabled**, `net password encryption reqd = 0`, and
  iso_1 as the server charset (client-requested utf8 is still converted
  server-side, see item 17). Add CI variants that enable SSL with a
  generated certificate, turn on password encryption, and use a utf8
  *server* charset (recipe in `reference-clients.md`). Otherwise TLS, RSA
  login and utf8-server behaviour stay untested.
- Don't re-host the image publicly (for example on GHCR): it contains SAP
  binaries under SAP's licence. `mirror.gcr.io`, or an authenticated Docker
  Hub pull, avoids that.

### 5.7 Runtime dependencies, charsets and `iconv-lite`

Target zero runtime dependencies. Node covers everything else:
- `node:net` and `node:tls` for transport.
- `node:crypto` for RSA-OAEP password encryption (`publicEncrypt`).
- `Buffer`/`DataView` for binary work.
- `TextDecoder` for some legacy decodes.
- `diagnostics_channel` for tracing.

What was checked on Node 22.22 (ICU 77):
- **Built-in and exact:** `utf8`, `iso_1` (`Buffer` `latin1` is true
  ISO-8859-1), `ascii_8`, UTF-16LE/BE for `unichar`/`univarchar`/`unitext`.
- `TextDecoder` (decode only, no encode) supports `cp1250–1258`, `iso-8859-*`,
  `shift_jis`, `euc-jp`, `gbk`/`gb18030`, `big5`, `euc-kr`, `koi8-r`,
  `macintosh`. It does **not** support `cp850`, `cp437`, `roman8`/`hproman8`,
  `cp874` or `cp936/949/950`. And it has a trap: on Node 22,
  `new TextDecoder('windows-1252')` returns U+0080 for byte 0x80 (it acts
  like ISO-8859-1), not `€`. Don't rely on it for cp1252.
- `iconv-lite` 0.7.3 covers all of the above in both directions, including
  cp850, cp437 and hproman8. It's pure JS, about 424 KB, and depends only on
  `safer-buffer`. tedious and mysql2 both use it.

Recommendation:
1. Ask for `charset: 'utf8'` in the login. ASE converts server-side even
   when utf8 isn't installed as a server charset (verified on the iso_1 test
   image). Only if the server refuses (ENVCHANGE/EED reporting a different
   client charset) accept the server's charset and transcode on the client.
2. Built-in codecs: utf8, iso_1, ascii_8, and the UTF-16 forms.
3. For anything else, accept a `codec` option, or load **`iconv-lite` as an
   optional peer dependency** (`peerDependenciesMeta.optional`, imported
   lazily with a clear `ECHARSET` error that names the missing package).
   That's acceptable: it keeps installs dependency-free for the common case
   (iso_1 or utf8 servers), and anyone on cp850/roman8/sjis servers gets a
   tested path.
4. Bundling small single-byte tables (cp850, cp437, roman8, mac, 256
   entries each) is a cheap later option that would remove the peer for the
   SBCS cases.

Implemented in M4.3 (D34), with one change: every single-byte charset is
built in, from ASE's own tables recorded on the wire (item 4), because
vendor tables differ from ASE's in places where ASE then stores the wrong
character without a word. iconv-lite serves the multi-byte charsets, and
`TextDecoder` nothing. See `docs/protocol/02-datatypes.md` §5.4.

---

## 6. Licensing and clean-room policy

(Practical guidance from an engineering point of view. It isn't legal
advice. Have counsel review the SAP EULA questions in §6.4.)

### 6.1 Project license: Apache-2.0

| | Apache-2.0 | MIT |
|---|---|---|
| Compatible with Beekeeper Community (GPLv3) and Commercial | yes | yes |
| Explicit patent grant and retaliation | **yes** | no |
| Porting from go-dblib or AdoNetCore.AseClient (both Apache-2.0) | the same license everywhere; keep notices and mark changes | allowed, but the ported files stay under Apache-2.0, so the repo is mixed-license (REUSE-style `LICENSES/`) |
| Node-ecosystem friction | low (TypeScript, `hdb` (SAP's HANA driver) and `msnodesqlv8` are Apache-2.0) | lowest |
| Paperwork | NOTICE file and changed-file notices | none |

Recommend **Apache-2.0**. It's the license of the two references most worth
porting from, it adds a patent grant (worth having for a protocol
implementation in a space where SAP and Microsoft are the main players), and
it works for Beekeeper in both editions. If the team decides to port no code
at all, MIT is just as good. Decide **before** the first port, because
relicensing ported files later isn't possible.

Also add a trademark line to the README: "SAP, Sybase and Adaptive Server
are trademarks of SAP SE; this project is not affiliated with or endorsed by
SAP." The package name uses "sybase" and "ase" to describe what it does.

### 6.2 What each reference may be used for

| Source | License (verified in `/home/user/refs`) | Allowed use |
|---|---|---|
| SAP/go-dblib | Apache-2.0 (REUSE metadata, © SAP SE). Its README's "API Calls" disclaimer is about using SAP products, not about the code license. | **May be ported or translated with attribution.** Keep the copyright and license notices, add a "modified from …" line (Apache §4b), and list it in NOTICE. |
| DataAction/AdoNetCore.AseClient | Apache-2.0 | Same as go-dblib. |
| thda/tds | BSD-3-Clause. The LICENSE text is the Go BSD template, so its copyright line reads "The Go Authors" and "Google Inc." | **May be ported with attribution.** Reproduce its LICENSE verbatim in `LICENSES/`, credit thda/tds as the source, and don't use the authors' names for endorsement. |
| leuphana/sybase-tds | MIT | Allowed, but there's little worth taking (§1). |
| tedious | MIT | Design ideas only, by choice (§2). If a small helper is ever adapted, attribute it like the others. |
| FreeTDS | LGPL-2.0-or-later (libraries); GPL-2.0 for some programs (e.g. `src/pool`) | **Factual reference only.** No porting, translating, paraphrasing code line by line, or copying comments or data tables. JS has no clean "linking" boundary, so LGPL-derived code would infect the files it lands in. |
| jTDS | LGPL-2.1 | Same as FreeTDS. |
| Wireshark TDS dissector | GPL-2.0-or-later | Same rule for its **source**. **Running** Wireshark or tshark to look at our own captures (including in CI or tooling) is fine. Using a GPL tool doesn't affect our license. |
| "Sybase TDS 5.0 Functional Specification" (unofficial copy) | © Sybase/SAP, all rights reserved | **Read for facts.** Token ids, field order, sizes and status bits are functional facts you need for interoperability. **Don't commit or redistribute the document**, and don't copy its prose or tables into our docs or comments. Paraphrase, and cite it by title and section. |
| SAP manuals (help.sap.com) | © SAP | Public documentation. Read freely, cite, don't copy text. |
| SAP binaries: jConnect, Open Client/isql, the ASE server | proprietary EULA | **Black box only** (§6.4). |

### 6.3 How the code base stays clean

1. **Protocol notes in our own words are the interface between research and
   code.** Facts learned from any source go into `docs/protocol/*.md` with a
   citation (source, file or section, commit SHA). For GPL/LGPL sources and
   the spec, the code is written **from those notes**, never with the GPL
   source open side by side. The same rule applies to AI agents. An agent
   that read FreeTDS or jTDS to answer a question records the *fact*, not
   code. Implementation agents work from `docs/protocol/` and captures, not
   from GPL trees.
2. **Ported code** (Apache or BSD only) must:
   - carry a header such as
     `// Portions derived from SAP/go-dblib <path>@<sha> (Apache-2.0). Modified.`;
   - carry an `SPDX-License-Identifier` line;
   - have an entry in `NOTICE` (or `THIRD_PARTY_NOTICES.md`);
   - have the upstream license text in `LICENSES/`.

   Running `reuse lint` in CI keeps this honest.
3. **The PR template gets a provenance checkbox:** "No code, comments or
   tables were copied from GPL/LGPL sources or from the TDS spec; ported
   permissive code is attributed." Reviewers reject ported code that has no
   provenance.
4. **Tests come from observed behaviour.** Golden fixtures are wire captures
   of *our* test server (§6.4), not byte arrays copied out of other projects'
   test suites. That rule covers permissive projects too, to keep provenance
   simple.
5. **Keep reference material out of the repo.** Clones and the spec copy go
   under `/home/user/refs/` (or `.cache/`). Jars fetched by
   `tools/capture-reference.sh` go in `.cache/jars`. Both directories must
   be git-ignored and never published (`files: ["dist"]` already keeps them
   out of the npm tarball).

### 6.4 SAP's own clients: wire captures versus decompiling

- **Observing network traffic is acceptable and recommended for
  interoperability.** That means running jConnect, isql or jTDS against our
  own ASE and recording the bytes on the socket. This is what
  `tools/capture-reference.sh` and `docs/research/reference-clients.md`
  already do. The bytes are protocol facts. Rules for captures:
  - Only capture test data you control.
  - Scrub or rotate credentials. The test password is fine. Never commit a
    capture from a real or customer server.
  - Keep the generated fixtures (JSONL/pcap) in the repo with a note on how
    they were produced.
- **Never decompile, disassemble or read decompiled output of SAP binaries.**
  `jconn4.jar` is trivially decompilable Java, which makes this tempting. It
  risks copying protected expression, it would taint the clean-room claim,
  and SAP's licence terms very likely forbid reverse engineering. EU law
  (Software Directive art. 6) allows decompiling for interoperability only
  when the information isn't otherwise available, and here it is, through
  the spec, open implementations and wire observation. This also covers
  third-party write-ups that paste decompiled jConnect code.
- **Don't redistribute SAP binaries.** That includes the jars, Open Client
  libraries and the Docker image. Note that `sybase` (rodhoward) and
  `@soinlabs/sybase` ship `jconn3.jar`/`jconn4.jar` inside their npm
  tarballs. Don't follow them.
- Have counsel confirm one thing: whether the EULA of the ASE Express or
  Developer edition (and the SDK containing jConnect/Open Client) restricts
  benchmarking, capturing or testing interoperability. Capturing our own
  session traffic to build a compatible client is ordinary industry
  practice (FreeTDS, jTDS and go-dblib all needed it), but the EULA wording
  is what counts.

---

## Appendix: sources and how this was gathered

- npm registry: `npm search` / `npm view` / `npm pack`, plus
  `api.npmjs.org/downloads/point/last-week/<pkg>`. Tarballs inspected:
  `sybase`, `@soinlabs/sybase`, `node-sybase`, `drizzle-sybase` 0.3.1 and
  2.0.1, `sybase-tds` 0.1.1, `dbgate-plugin-sybase`,
  `@mayki-kicas/n8n-nodes-sybase`, `@itentialopensource/adapter-db_sybase`,
  `tedious` 20.3.7, `@biomejs/biome` 2.5.15 (rule groups), `iconv-lite` 0.7.3.
- GitHub repository search for TDS 5.0 / Sybase Node projects. Also found:
  `erlangbureau/jamdb_sybase` (a pure-Erlang ASE driver, possibly another
  reference; its license wasn't checked).
- Beekeeper Studio: sparse clone at `/home/user/refs/beekeeper-studio`.
  Files read: `BasicDatabaseClient.ts`, `types.ts`, `models.ts`,
  `sqlserver.ts`, `SqlServerCursor.ts`, `anywhere.ts`, `SqlAnywherePool.ts`,
  `dialects/{sqlserver,anywhere}.ts`, `esbuild.mjs`, `package.json`.
- ASE behaviour (statement separators, pagination, textsize, PRINT,
  installed charsets, SSL and password-encryption settings) was checked with
  `isql` inside the running `blieusong/ase-server` container. Installed
  charsets were also checked in `datagrip/sybase:16.0`.
- Node and Electron versions: `nodejs.org/dist/index.json`,
  `nodejs/Release/schedule.json`, `releases.electronjs.org/releases.json`.
