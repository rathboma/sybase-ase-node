# Architecture

`sybase-ase-node` is a pure TypeScript client for SAP (Sybase) Adaptive
Server Enterprise. It speaks **TDS 5.0** directly over TCP/TLS, with no native
addons, no Java bridge and no ODBC. This document describes how the code is
organised and the decisions behind it. The protocol itself is documented in
[`docs/protocol/`](protocol/); the milestone plan is in [`PLAN.md`](PLAN.md).

## Goals and non-goals

Goals:

- Works anywhere Node runs (Electron included: Beekeeper Studio is the first
  consumer), installs with zero native compilation.
- Correct first: values decoded losslessly, server errors and messages
  surfaced faithfully, connection always left in a known state.
- Behaves like SAP's own clients on the wire (jConnect / Open Client), so
  server-side behaviour matches what DBAs expect. When unsure, capture what
  jConnect does (`tools/capture-reference.sh`) and do the same.
- Streaming results with backpressure; cancellation that leaves the connection
  usable.
- Small, typed, promise-based API, plus a pool.

Target runtime: Node `>=22.12` (Electron 44 / Node 24 for Beekeeper). See
`docs/research/ecosystem.md` §5 for the toolchain.

Non-goals (for 1.0): Kerberos/GSSAPI and SSO auth (LDAP and PAM work:
they are server-side, the client sends an ordinary password, 01 §7.5),
ASE Cluster Edition
failover/HA login redirection, bulk copy (planned post-1.0), server-side
cursors (only if streaming proves insufficient), TDS 7.x / MS SQL Server
(use `tedious`), SAP IQ / Replication Server specifics (may work, untested).

Target servers: ASE **16.0** (SP02+) is primary. ASE **15.7** is secondary.
Older versions are best effort.

## Layering

```
┌─────────────────────────────────────────────────────────────┐
│ Public API      Connection · Pool · Request · types/errors  │  src/connection.ts, src/pool.ts, src/index.ts
├─────────────────────────────────────────────────────────────┤
│ Session         login orchestration, request queue,         │  src/session/
│                 response assembly, attention, tx state      │
├─────────────────────────────────────────────────────────────┤
│ Transport       net/tls socket, timeouts, backpressure      │  src/transport/
╞═════════════════════════════════════════════════════════════╡  ← no I/O below this line
│ Protocol        packets ⇄ messages ⇄ tokens                 │  src/protocol/
│   framing       PacketReader / PacketWriter                 │
│   tokens        TokenStreamParser + one module per token    │
│   requests      Language · DBRPC · Dynamic · Attention      │
│   login         login record + capabilities + pwd crypto    │
├─────────────────────────────────────────────────────────────┤
│ Data types      type info + value codecs, charsets          │  src/types/, src/charset/
├─────────────────────────────────────────────────────────────┤
│ Bytes           ByteReader / ByteWriter (endian-aware)      │  src/protocol/bytes/
└─────────────────────────────────────────────────────────────┘
```

### Rule 1: the protocol core is sans-I/O

Everything under `src/protocol`, `src/types` and `src/charset` is pure. It
takes bytes in and gives tokens/values out (or the reverse), with no
sockets, timers or promises. This is what lets us:

- replay captured byte streams from jConnect/isql/jTDS
  (`test/fixtures/captures/**.jsonl`) through the parser in unit tests, split
  at **every** byte boundary, so the incremental parser is exercised
  exhaustively without a server;
- compare our encoders' output byte-for-byte with what SAP's clients send;
- fuzz the parser (malformed input must throw an `EPROTOCOL` error, never
  hang or crash the process).

### Rule 2: one request at a time per connection

TDS 5.0 is half-duplex per dialog: a client sends a request message and must
read the whole response before sending the next request. The one exception
is the attention (cancel) packet, and the probes that follow it, which the
session sends itself before the next request gets its turn. `Connection`
keeps a FIFO queue of requests and runs one at a time. Concurrency comes
from `Pool`.

(The packet header has a "channel" field and go-dblib implements multiplexed
channels. We don't. Every packet uses channel 0.)

## Bytes: `ByteReader` / `ByteWriter`

- `ByteReader` reads across a list of `Buffer` chunks without concatenating
  them, so there's no copy per packet. Reads are synchronous. If not enough
  bytes are buffered it throws the `NEED_MORE_DATA` sentinel (a frozen
  singleton, not an `Error`, so no stack capture). Each read is
  all-or-nothing: a read that throws hasn't moved. Callers `mark()` before a
  token, `commit()` after it and `reset()` on `NEED_MORE_DATA`, then
  `compact()` to drop the chunks read before the mark. `view(n)` returns a
  zero-copy slice when the bytes lie in one chunk.
- Integer, float, money and datetime reads take the **session byte order**.
  The client chooses it in the login record and the server honours it (see
  `docs/research/reference-clients.md`). We send little-endian. Readers are
  parameterised so the test suite can also decode jConnect's big-endian
  captures. Two things ignore the session order and have explicit
  big-endian methods: the packet header length (`u16be`) and the
  NUMERIC/DECIMAL magnitude (`bigUintBE`, or `uintBE` for one of up to 6
  bytes, which is an exact number and much cheaper, 02 §3.8).
- `ByteWriter` is a growable buffer with the same endian-aware API, plus
  `setU16`/`setU32` to patch a length once the body after it is written.

## Protocol layer

### Framing

- **Outgoing**: a *message* (login, language, RPC, dynamic, logout...) is
  encoded as one contiguous payload, then cut into packets of the negotiated
  packet size (header 8 bytes; `EOM` bit 0x01 on the last packet). Packet type
  is 0x02 for login and 0x0F for all TDS 5.0 requests. Attention is a bare
  8-byte packet of type 0x06.
- **Incoming**: `PacketReader` strips 8-byte headers and yields each packet
  as it completes, with the type of its message's first packet and `EOM`;
  the connection pushes the payloads into the token parser. Tokens can and
  do span packet boundaries. Messages are delimited **only** by the EOM bit:
  responses normally arrive as type 0x04, but ASE switched to 0x0F in the
  middle of a message during login negotiation.
- Packet size: the client proposes one in the login record, and the server
  confirms with `ENVCHANGE` type 4. The writer always uses the confirmed
  value.

### Token stream parser

`src/protocol/tokens/`: `index.ts` has the token codes, names and the
length rule; `token-stream-parser.ts` the parser. `parser.push(payload)`
appends a packet's payload; `parser.next()` returns the next complete token
or `undefined` if more bytes are needed; `parser.endMessage()` after the
packet with EOM checks that no partial token is left (a token never spans
messages). Rules:

- The token byte alone gives the **length kind** (03 §1.2): fixed 1/2/4/8,
  a u8/u16/u32 length prefix, or none ("described by the previous
  ROWFMT/PARAMFMT/ALTFMT"). `tokenLength(code)` implements that rule once,
  from a 256-entry table, for decoding and skipping alike.
- Every token type has a decoder `(reader, ctx) => Token` in
  `src/protocol/tokens/<name>.ts`, registered by code in a `Map` handed to
  the parser. Tokens with a length and no decoder are skipped and reported
  through `onSkip` (for the debug hook). A no-length token without a decoder,
  or a byte that is no token, is `EPROTOCOL`: there's no finding the next
  token. Errors are sticky, like `PacketReader`'s.
- A decoder for a token with a length gets a reader holding exactly the
  body, so `reader.available()` is what's left of the token, reading past
  the end is `EPROTOCOL`, and unread trailing bytes are skipped: the parser
  always advances by the declared length. The one exception is `ALTFMT`,
  whose length ASE undercounts for a unichar operand (03 §5.3): it is read
  from the stream like a no-length token, then advanced to the declared
  length if that is longer.
- For length-prefixed tokens the parser waits until the whole body is
  buffered, so a huge token is decoded once, not re-parsed for every
  incoming packet. No-length tokens (`ROW`, `PARAMS`...) are read straight
  from the stream: most rows fit in what has arrived, so the first try
  decodes as it goes. A try that runs out of bytes rewinds to the token
  byte and notes how many more bytes the read that stopped needed
  (`ByteReader.shortfall()`); the parser tries again only once those have
  arrived, and then first runs the decoder's `frame` (a walk over the
  value lengths, `skipValue`, that decodes and copies nothing). Only when
  the walk finds the whole token buffered is it decoded, once. Without
  this, a row of several big LOBs was decoded again for every packet,
  quadratic in its size (#90). Retries are now at value boundaries, not
  packets, and each costs a walk, not a decode. A walk starts again from
  the token byte, so a BLOB value of many small chunks (Java objects,
  locators) still costs a walk per chunk; streaming LOBs (#48) would want
  the walk to resume where it stopped.
- Parse context (`ctx`) carries the byte order, the charset decoder, the
  current param format (set by `PARAMFMT`/`PARAMFMT2`, needed for `PARAMS`),
  the current row format (set by `ROWFMT`/`ROWFMT2`, needed for `ROW` and
  `KEY`) and the COMPUTE formats by id (set by `ALTFMT`, needed for
  `ALTROW`; a row format clears them). The negotiated capabilities join it
  when a decoder needs them.
- `decoders.ts` registers every decoder by code (`TOKEN_DECODERS`) and
  exports the `Token` union. Decoders return what was sent: status bits stay
  raw, with helpers such as `hasMore(done)` and `rowCount(done)` (D20).
- Tokens are plain objects (discriminated union on `type`; the parser is
  generic over the union). Values in `ROW` and `PARAMS` are decoded eagerly
  into JS values using the column's type info.

### Requests (client → server)

| API | Message |
|---|---|
| `query(sql)` | `TDS_LANGUAGE` (0x21) |
| `query(sql, params)` | `TDS_LANGUAGE` with status `0x01` + `TDS_PARAMFMT` (or `PARAMFMT2` when only it can describe the parameters) + `TDS_PARAMS`, with `?` / `:name` rewritten to `@p1...` (see `src/sql/`, D36) |
| `execute(sql, params)` | same as `query`, but results are streamed as events |
| `callProcedure(proc, params)` | `TDS_DBRPC` (0xE6), or `TDS_DBRPC2` for names over 255 bytes, + `PARAMFMT` (or `PARAMFMT2`) + `PARAMS`, named (`@a`) or positional, outputs flagged `TDS_PARAM_RETURN` (`src/protocol/requests/rpc.ts`, D39) |
| `executeMany(sql, rows)` | `TDS_LANGUAGE` with status `0x05` (params + batch params) + one `PARAMFMT` for every row + a `PARAMS` per row, requests of one packet each (a bigger row alone: ASE 15.7 runs what follows a stopped batch's packet as a request), sent back to back in one turn; values widened to one format per column (`src/types/param-batch.ts`), DONEs attributed to rows by `BatchTracker` (`src/session/batch.ts`); needs request capability 99 (03 §2.4, D47) |
| `prepare(sql)`, `ps.query(params)`, `ps.close()` | `TDS_DYNAMIC2` (0x62; `TDS_DYNAMIC` 0xE7 without WIDETABLE) PREPARE of `create proc <id> as <sql>`, the only PREPARE `src/protocol/requests/dynamic.ts` can build; EXEC + `PARAMFMT` + `PARAMS`, unnamed, the format left out (`SUPPRESS_PARAMFMT`, capability 104) when the statement's last execution sent the same; DEALLOC. A PREPARE refused with 7332 falls back to a LANGUAGE command with parameters per execution, as `query()` sends (D48) |
| `cancel()`, an aborted `signal`, a timeout, `break` | attention packet (type 0x06), drain to `DONE` with `DONE_ATTN`, then probes (`select @sybase_ase_node_sync_<n>`, answered with error 137) until the server answers in step (03 §8.4, D41) |
| `ping()` | `TDS_OPTIONCMD` (0xA6) LIST of one option, answered with its INFO: no SQL is parsed or run (03 §7.2) |
| `close()` | `TDS_LOGOUT` (0x71), then wait for `DONE` (2 s at most), then socket end |

Why language + params by default: both jConnect and jTDS first try a dynamic
prepare and fall back to language + params whenever the `?` sits somewhere
ASE's dynamic SQL disallows (e.g. a select list). Language + params works
everywhere and costs one round trip. See `docs/research/reference-clients.md`.

### Login

`buildLogin(config) → Buffer` produces the fixed-layout 568-byte login record
followed by a `TDS_CAPABILITY` token (the whole thing is one login message,
sent in 512-byte packets).
Capabilities live in `src/protocol/capabilities.ts` as named bit constants.
We send one canonical, live-verified set (`docs/protocol/01-packets-and-login.md`
§5.4). It matters: ASE silently downgrades wire types when bits are missing
(bigint → NUMN, unitext → IMAGE, strings > 255 bytes truncated). The
server's echoed capability token tells us what it agreed to. Passwords are
RSA-encrypted by default (ENCRYPT3). Password encryption (RSA, negotiated with
`TDS_MSG`) lives in `src/protocol/login/` and is driven by the session layer
because it needs an extra round trip. Full byte layout:
`docs/protocol/01-packets-and-login.md`.

## Data types

`src/types/` decodes values by family (`integer.ts` with bit,
`float.ts`, `money.ts`, `datetime.ts`, `numeric.ts`, `decimal.ts`,
`character.ts`, `lob.ts`; binary is a slice in `values.ts`) and maps them
to JS. `readTypeInfo()`/`writeTypeInfo()` (`datatypes.ts`) read and write
the per-column format info in ROWFMT/PARAMFMT (length, precision/scale,
locale...), and `readValue()`/`writeValue()` (`values.ts`) decode a value
for ROW/PARAMS and frame encoded bytes by the type's layout. The JS side
of parameters (type inference, checks, conversion) is in
`param-encoder.ts` (and `param-batch.ts` for `executeMany`), with the
encoder of each type under `param-encode/` (`numeric.ts`, `temporal.ts`,
`text.ts`), which use the families' low-level writers (`writeNumeric`,
`writeMoney`, `writeBlob`...). Whether the server granted the request
capability a parameter's format needs is the session's check
(`src/session/encode.ts`, through `ParamContext.capabilities`); the
encoder only reads what was granted to send a Date as BIGDATETIMEN or,
without it, DATETIMN(8).

Default JS mapping (`docs/protocol/02-datatypes.md` §4). The `types` option
(`src/types/type-options.ts`) changes it on the connection and per request,
the request's choices overriding the connection's one by one. The session
puts each message's mapping in the parse context as it sends the message
(the driver's own requests get the defaults), and the decoders read it,
so each value is decoded once, straight to what was asked for (D33).

| ASE | JS default | Options (`types`) |
|---|---|---|
| tinyint, smallint, int, unsigned smallint/int | `number` | |
| bigint, unsigned bigint | `bigint` | `bigint: 'string'`, `'number'` (lossy) |
| real, float | `number` | |
| numeric, decimal, money, smallmoney | `string` (exact) | `decimal: 'number'` (lossy) |
| datetime, smalldatetime, date, bigdatetime | `string` of the wall-clock time to the type's precision: `2026-10-12 13:14:15.996`, `2026-10-12 13:14:00`, `2026-10-12`, `2026-10-12 13:14:15.123456` (D29) | `dateTime: 'date'`: a `Date` whose UTC fields (`timeZone: 'utc'`, the default) or local fields (`'local'`) are that time; bigdatetime cut to ms |
| time, bigtime | `string`: `13:14:15.996`, `13:14:15.123456` | the same, a `Date` on 1900-01-01 (D32) |
| char, varchar, text, xml, unichar, univarchar, unitext | `string` | |
| binary, varbinary, image, timestamp | `Buffer` | |
| bit | `boolean` | |
| LOB locators (BLOB 6-8), INTERVAL | `Buffer` (opaque) | |
| NULL | `null` | |

Parameters go the other way (`src/types/param-encoder.ts`, D37): a JS
value, or a `{ type, value }` whose type is one of the `sql.*` descriptors
or an ASE type name (`src/types/param-types.ts`), becomes a PARAMFMT entry
and its PARAMS bytes, checked before anything is sent (`EPARAM`). Without a
type the value decides: numbers as INTN or FLTN, bigints as INTN, UINTN or
NUMN, strings and buffers by their size as VARCHAR/VARBINARY, then
LONGCHAR/LONGBINARY up to 16 KiB (counted in the server's charset), then
BLOB (in the server's charset, which the server doesn't convert), a
string the server's charset can't hold as UTF-16, a `Date` as
BIGDATETIMEN (DATETIMN(8) where the server lacks it), and NULL as VARBINARY, the type that converts into the most
others. So the encoder knows the server's charset as well as the
session's, and the capabilities the server granted: a type it didn't
grant is `EPARAM` (D38). `encodeParamTokens()`
(`src/protocol/tokens/params.ts`, on `encodeParamFormat()`) frames them
as PARAMFMT and PARAMS, PARAMFMT2 only when PARAMFMT's length can't hold
the format, for the language command (`encodeLanguageWithParams`,
`src/protocol/requests/language.ts`), the procedure call, the prepared
statement's execution and the login's password reply, which always
takes PARAMFMT (01 §7.2). `executeMany`'s batch
(`encodeLanguageBatch`) writes one format and a PARAMS per row. The session builds it when the request's turn comes, in the
charset the session is in by then (D38).

Character data: the login asks for client charset **`utf8`**, or the
`charset` option. ASE converts from the server charset (verified on an iso_1
server), so all text is UTF-8 on the wire and Node's built-in codecs are
enough. A side effect: `char` and `varchar` columns then arrive as
`LONGCHAR` with their max length scaled by the charset expansion factor. If
the server refuses the client charset, the session follows the server's
(ENVCHANGE with an empty new value), and after `set char_convert` it asks
`@@client_csname`, with `print` so that chained mode on 15.7 opens no
transaction (D26). A charset name resolves to a codec once per session
(`src/session/charsets.ts`): the `codec` hook first, then the built-in ones
(`utf8`, `iso_1`, `ascii_8`, `ascii_7`, `src/charset/index.ts`, and every
other single-byte charset from ASE's own tables, recorded on the wire,
`src/charset/single-byte.ts`), then for the multi-byte ones iconv-lite, an
optional peer dependency loaded synchronously the first time a charset
needs it (`src/session/iconv-lite.ts`), through an explicit ASE-name table
that refuses what ASE's charset lacks (`src/charset/iconv-lite.ts`, 02
§5.4). No codec is `ECHARSET`, before the login for the requested charset.
Encoding never sends a byte ASE would read as another character: that is
`ECHARSET` too (D34). `unichar`/`univarchar`/`unitext`
are UTF-16 on the wire regardless of charset, in the session byte order
(`src/charset/utf16.ts`).

## Session layer

`src/session/` turns tokens into request outcomes:

- **Login orchestration**: send login → handle optional `TDS_MSG` password
  negotiation → collect `LOGINACK`, `ENVCHANGE`s (database, charset, packet
  size, language), server capabilities, messages → success, or `AseError`
  with code `ELOGIN`.
  Then run the post-login setup batch (`set textsize 2147483647`, plus
  configurable `set` options) and `init`.
- **Modules** (#96): `session.ts` keeps the request queue and the
  session's state, and ties the parts together. Beside it:
  `response-channel.ts` (`ResponseChannel`: one message out and its
  response read to the final DONE, the transaction flag that DONE carries,
  a cancel's attention and probes, and while the session opens the
  opening policy for a failed login script's unasked message, 01 §6.4;
  it talks to the session through a small host interface and to anything
  transport-shaped, so it is tested without a socket), `turn.ts`
  (`RequestTurn`: a streamed request's execution and the session's side of
  it: pause and resume, the cancel before or after its send, the timeout
  that doesn't count paused time (D51), the D50 abandon check, a batch's
  messages one by one; and `RequestStreamer`, how the request modules
  queue a request through `Session.stream()`), `charsets.ts` (`SessionCharsets`: which
  charset text is in, as the login's ENVCHANGE and `set char_convert`
  move it, 02 §5.1; the `@@client_csname` check goes in as a callback),
  `statements.ts` (`PreparedStatements`: the prepared statements'
  requests, DYNAMIC PREPARE, EXEC and DEALLOC, queued through the
  session's `stream()`, and the `StatementRegistry` of their ids and last
  formats, 03 §4), `batch.ts` (`executeBatch`, `executeMany()`'s
  request queued through the session's `stream()`; `packBatch`, how its
  rows go into requests; and `BatchTracker`, 03 §2.4), `cancel.ts`
  (`Cancel`: one cancel's state machine, fed the tokens and the ends of
  messages: the acknowledgement, the probes, its timer, 03 §8), `open.ts`
  (`openSession()`: the stream, the login and its retry in clear, an
  expired password's change, the setup and its SQL, `setupRequests()`,
  under the connect timeout), `login.ts` (`logIn()`: the login exchange
  through a send callback, reading the login's answer, the password
  reply; and the SQL of an expired password's change),
  `encode.ts` (`RequestEncoder`: the messages of SQL requests and
  procedure calls, the plain LANGUAGE ones of the charset sync and the
  cancel probes, and the parameter encoder's view of the session) and
  `types.ts` (the config and the request types).
- **One request path** (#97): every request, the driver's own included
  (the setup batch, `init`, `sp_password`), goes through `stream()` →
  `perform()` → `RequestTurn.send()` → `ResponseChannel.send()`, so one `ResponseReader` decides what is an
  error. The driver's own requests (`Session.own()`) decode by the
  default mapping, take no request timeout and drop their rows; their
  messages go to `loginMessages` while the session opens, then to the
  `'message'` event, and an error carries no `partial`. `runSql()`, for
  tests, is the same keeping the raw tokens. The charset check
  (`syncCharset`) is a bare channel `send()` that picks out its marker message
  as it comes. Only the login and the logout, which have no request
  turn, read a whole response with `exchange()`.
- **Response assembly** per request: a `ResponseReader`
  (`src/session/response.ts`) turns the tokens into result events as the
  packets arrive and hands them to a sink. A result set starts at
  `ROWFMT`/`ROWFMT2`. `DONE`/`DONEINPROC` close a result and carry row
  counts. `RETURNSTATUS` and the output parameters after
  it (`PARAMFMT2` + `PARAMS`, or `RETURNVALUE` tokens without WIDETABLE)
  attach to the request; the `PARAMFMT`/`PARAMS` after an EED with extra
  data are the message's, up to the next DONE. A procedure call keys the
  outputs as its parameters were given (`src/session/procedure.ts`). `EED` messages become errors or info by severity. The request
  completes at a `DONE` without `DONE_MORE` *and* EOM.
- **Streaming** (`src/session/execution.ts`, M6.1): every user request is
  an `Execution`. Its events wait in a queue for the application; past
  `highWaterMark` waiting events the execution asks the session to pause
  the transport, and to resume once half have been taken, so the server
  waits on TCP's window while the application catches up. `collect()`
  switches the sink to a `ResultCollector` that builds the `QueryResult`
  as the tokens arrive (no event objects, no pausing): `query()` and
  `callProcedure()` are `collect()`ed executions, so there is one response
  path. Only the request in flight may pause, and the end of its response
  always resumes, so a paused execution can't stall the next request.
  Once `close()` is called (or `pool.end()`, for the pool's own
  executions), an execution no reader has taken is cancelled when it
  pauses instead of waited for (D50): nobody will read it. One being read
  is waited for.
  Server errors are kept as the response is read and decided at EOM: the
  iterator throws after the last event, `collect()` rejects with the
  `QueryResult` as `partial` (or both resolve, with `errors: 'report'`).
- **Cancel** (M6.2, D41; 03 §8): every streamed request can be cancelled,
  by its `Execution` (`cancel()`, leaving the loop), by its `signal`, by
  its timeout (`timeoutMs`, or the connection's `requestTimeoutMs`, counted
  from the send, stopped while reading is paused for the execution, D51)
  and by `conn.cancel()`. All four end in
  `ExecutionStream.abort(reason)`, which drops the events waiting and asks
  the session to stop the request. One still queued is never sent and
  fails at once. For one in flight the session sends the attention (never
  when nothing is in flight: an idle attention is acknowledged too, and
  would have to be read), then reads and drops the response up to the
  message with `DONE_ATTN`; a response that had already completed comes
  first, the acknowledgement after it in a message of its own. Then it
  **puts the connection back in step**: after the acknowledgement ASE
  sometimes sends one more `DONE`, or throws the next request away and
  answers it with a bare `DONE`, so the session sends probes whose answer
  names them (`select @sybase_ase_node_sync_<n>` → error 137) until one is
  answered. Only then does the request fail, with the cancel's reason
  (`ECANCEL`, `ETIMEOUT`), so by the time the caller hears of it the
  connection is ready and `inTransaction` is right. `cancelTimeoutMs`
  bounds the whole of it; past that the connection is destroyed with
  `ECANCEL_TIMEOUT`. A `DONE_ATTN` nobody asked for is `EPROTOCOL`.
- **State**: `loggingIn → ready ⇄ busy (⇄ cancelling) → closing → closed`.
  Any protocol violation or socket error moves to `closed` and fails all
  queued requests. A connection is never reused after an `EPROTOCOL` error.
  On the way to `closed` (M6.3, D42) the request in flight fails with why
  (`ESOCKET`, `ECLOSED`, `EPROTOCOL`, `ECHARSET`, `ECANCEL_TIMEOUT`, or
  the reason given to `destroy()`), `close` is emitted once with it, and
  every request queued behind, and every one made later, fails with
  `ECLOSED` whose cause is that error (none after `close()`), as never
  sent: whatever is wrong with its values, it isn't encoded. Bytes from
  the server with no request in flight are `EPROTOCOL`: a whole packet as
  it arrives, bytes left over when a response ends at once, and fewer than
  a packet's when the next request would be sent (it isn't), since read
  as the start of its answer they would leave it waiting for good. One
  exception while the session opens: a failed login script's message (a
  lone EED 1638 with no DONE, then the server closes; 01 §6.4) may come
  unasked, or in place of a request's answer. Such a message is read to
  its end, a request sent meanwhile waits for it unsent, and the connect
  fails with `ELOGIN` for the 1638; any other unasked message there is
  `EPROTOCOL` at its end.
- Tracks `ENVCHANGE` (current database), and whether a transaction is
  open from the `DONE_INXACT` of each response's last `DONE` (03 §5.5;
  TranState is diagnostic only).
- **Transactions** (`src/session/transaction.ts`, M8.1, D45): ASE's own
  statements as language requests, through the same request path as
  `query()` (so they queue, take `signal`/`timeoutMs` and fail with
  `ServerError`): `begin tran`, `commit tran`, `rollback tran [sp]`,
  `save tran [sp]`. Every connection handle reaches its session through
  one `SessionAccess` (`src/session/access.ts`, #98): `live()`,
  `forRequest()`, `owner()`, its transaction `scope`, the option
  resolvers (which add the handle's turn check) and `traced()`. A plain
  `Connection`'s is `ConnectionAccess`; a transaction's handle and a
  pooled one supply their own (`TransactionAccess`, `PooledAccess`), and
  prepared statements and `runTransaction()` take the access of the
  handle that made them. What the helpers remember of a session's
  transaction (the isolation level to put back, the savepoint count) is
  `Session.transactions`, a `TransactionMemory`; the guard that keeps two
  `transaction()` calls on one handle (or one scope) from overlapping is a
  `TransactionSlot` (both in `src/session/transaction-state.ts`).
  `transaction(fn)` gives `fn` a `TransactionConnection`
  (`src/connection.ts`): the same session, reached through `live()`, which
  throws once `fn` has settled or the outer connection can't be used (a
  released pooled one), and with a turn check on every request
  (`ResultOptions.check`, run when the request's turn comes, before
  encoding): a transaction the server no longer has open refuses the
  request, `ETRANSACTION`, unsent. Its `transaction()` nests with `save
  tran sybase_ase_node_sp_<n>`, one at a time. A top-level one refuses to
  start while another runs on the connection, or (decided at its turn,
  `Session.executeAtTurn()`) while a transaction is open. Every statement
  `transaction()` sends goes through `live()` again, so one still running
  when its pooled connection is released sends nothing more. The
  connection's own request methods go through `forRequest()`, which on a
  transaction's connection also refuses requests while a nested
  `transaction()` runs (they would land after its savepoint) and refuses
  `commit()`, `beginTransaction()` and a whole `rollback()`: the nested
  call's own statements use `live()`. A commit cut short with the
  transaction gone is `ETRANSACTION`, outcome unknown. A transaction's own isolation level is set
  in the same request as its `begin tran`, and the session's
  (`session.isolationLevel`, sent in the setup batch) is put back with the
  `commit tran` (`if @@trancount = 0 set transaction isolation level N`,
  so an inner commit leaves the outer's level) or `rollback tran` that
  ends it, as ASE keeps a level set inside a transaction for the session
  (LIVE). `Session.drain()` waits for the requests queued so far without
  sending anything, for a decision that needs the server's state (the end
  of a nested `transaction()`, the pool's reset). Objects that make
  requests (M9's prepared statements too) hold the `Connection` and reach
  the session through `live()`, so a released pooled handle stops them.
  A `PreparedStatement` (`src/prepared.ts`) runs its executions through
  the connection's `forRequest()` (so a `transaction()`'s connection
  stops them with the transaction) and deallocates through its
  `owner()`, which for a transaction's connection is the connection it
  was given for: the statement outlives the transaction on the server.
  The session keeps the ids it prepared and the format each last sent,
  forgets them when it closes, and `deallocateAll()` drops them for the
  pool's reset.
## Pool

`src/pool.ts` (M8.2, D46). `createPool(options)` checks the connect
options once and opens sessions with `openSession()` as requests need
them, up to `max`; `min` are opened up front and after a close. Idle
sessions wait in a LIFO list (the most recently used first, so the rest
age out under `idleTimeoutMs`); callers wait in a FIFO queue, each with
its `acquireTimeoutMs` timer (`EPOOL_TIMEOUT`) and `signal` (`ECANCEL`).
A new session is opened only for a waiter nothing else is coming for
(waiters > sessions opening + being validated), and goes to the longest
waiting caller, not necessarily the one it was opened for; a failed open
rejects that caller with the connect error, so a down server fails fast.

`acquire()` hands out a `PooledConnection`: a `Connection` subclass over
the pool's session, made for that hand-out. Connection methods reach the
session through `live()`, which a released `PooledConnection` makes throw
`ECLOSED`, so a stale reference can't run a request on a session that
someone else now holds; its `state` reads `closed`, `cancel()`, `close()`
and `destroy()` do nothing. The pool, not the handle, listens to the
session's close and messages, and passes them to whoever holds it.

`release()` drains the holder's requests, then resets the session. While
it drains, an execution of the holder's that fills its `highWaterMark` is
cancelled (`ECLOSED`), read or not: the holder has let go, and an
iterator dropped part-way would otherwise hold the slot for good (D50).
The reset (`onRelease: 'rollback'`, D46): one request when anything needs undoing,
`rollback tran` (with the isolation level put back) when a transaction is
open, `use [<database>]` when the database isn't the one it had after
setup, none otherwise; a function `onRelease` runs after that with a
handle valid only meanwhile. A session that fails its reset, or is still
in a transaction after it, is destroyed instead of reused (the server
rolls back on disconnect). So are sessions that close by themselves
(the server dropped them, `EPROTOCOL`, `ECANCEL_TIMEOUT`): the session's
`onClose` forgets them at once, idle or held, and one that closed before
the pool could hear of it is a failed open. A new session that
`session.init` left in a transaction is rolled back before its first
hand-out. `validate: 'onAcquire'` pings an idle session (OPTIONCMD, no
SQL) before handing it out, giving up after 5 s. Sessions being logged
out (idle too long, too old, the pool ending) count against `max` until
they have closed, so the server never sees more. `end()` rejects the
waiters, aborts the connects under way, logs the idle sessions out, and
the held ones once they come back; it resolves when the last one is
closed. A `pool.execute()` nobody reads is cancelled once it fills
(D50), so it can't hold `end()`. Failures of the pool's own work that no caller
would hear of (a connect for `min`, a failed validation or reset, an
`onRelease` that throws, an idle connection dropped) are emitted as
`'connectionError'` `{ error, phase }`, not `'error'`, which would crash
an application with no listener (#100). A released `PooledConnection` reports `inTransaction` and
`database` as they were at release.

`pool.query()`, `callProcedure()`, `executeMany()` and `withConnection()` are acquire,
run, release; `pool.execute()` returns a `DeferredExecution`
(`src/pool/deferred-execution.ts`) at once (#99) and acquires for it.
Until a connection comes, a cancel (or its signal) aborts the acquire:
nothing is sent and the reading fails with the reason. A reader may
take it before then. Once a connection comes, the request runs there as
an ordinary `connection.execute()` with the same options and signal, and
the deferred execution forwards to that one, handing it a reader that
came first. The connection goes back once the session is done with the
request (`ExecutionStream.settled`: the response read into the
execution, or the request failed or was cancelled and acknowledged),
whether or not the reader has caught up; the deferred execution's end of
reading (the loop's last step, `collect()`, `cancel()`, leaving the loop)
waits for that hand-back, so a caller that has read it finds the
connection free.

## Transport

`src/transport/` opens the byte stream and moves packets over it. The stream
is a `net.Socket`, or any `Duplex` the caller's `socket` hook returns (an
SSH tunnel, say), and with the `tls` option, TLS over either
(`src/transport/tls.ts`, D44). ASE TLS is TLS from the first byte (no
in-band upgrade like MS-SQL's PRELOGIN), so `tls.connect({ socket })` runs
before the login, with OpenSSL's empty fragments off (ASE 15.7 misreads
the login with them), and its socket is wrapped in a stream that hands
each write to TLS only once the one before it has gone: one TLS record per
packet, as ASE answers no request whose packets share a record (01 §8.2).
The transport above it is the same either way. A handshake failure is
`ETLS`, with a hint for the usual causes. Each message goes out in one corked write;
incoming bytes go through `PacketReader`; the end of the stream is reported
once, with its reason (`ESOCKET`; `EPROTOCOL` for bytes that aren't TDS,
or an end before one whole packet came, `ETLS` when those bytes were a TLS
alert, from an SSL port; `ECLOSED` for an end part-way
through a packet or a message after that, which is how ASE drops a killed
session mid-response, 01 §9; or none for a plain close between messages).
The connect timeout covers the socket, the login and the setup batch (D23).
`pause()`/`resume()` stop and restart reading for row-stream backpressure:
a pause takes effect between packets (the packet being handled is
finished, so up to one packet's rows arrive past the mark), the packets
already received wait in the `PacketReader`, and so does the news of the
stream's end, so it is reported after them; a socket error is reported at
once. `attention()` writes the cancel packet; as a message is always
written whole, it can't land between two packets of a request. TCP
keepalive is on for the sockets the driver opens (`keepAlive`, probing
after 30 s idle by default), so a connection whose peer has silently gone
closes with `ESOCKET` instead of hanging the next request; a stream from
the `socket` hook is the caller's to configure.

## Public API

The canonical API proposal, with full TypeScript interfaces, is
[`docs/research/ecosystem.md` §4.3](research/ecosystem.md#43-typescript-sketch-of-the-main-interfaces).
Milestones implement it incrementally. In short:

```ts
import { connect, createPool, parseConnectionUrl, sql } from 'sybase-ase-node';

const conn = await connect({
  host: 'localhost', port: 5000, user: 'sa', password: 'sybase',
  database: 'ase_node_test', appName: 'my-app',
  tls: false,                    // true | tls.connect options, for an SSL port
  passwordEncryption: 'require', // 'require' | 'prefer' | 'disable'
});
// or a URL: plain options in the query, unknown names refused (#95)
const c2 = await connect('sybase://sa:sybase@localhost:5000/ase_node_test?charset=utf8');
const opts = parseConnectionUrl(url);   // ConnectOptions, to spread with tls, hooks, pool sizes

// Buffered: all result sets, row counts, messages
const r = await conn.query('select id, name from t where id > ?', [10]);
r.rows; r.resultSets; r.rowCounts; r.statementCounts; r.messages;

// Streaming with backpressure: an async iterable of events; break = cancel
for await (const ev of conn.execute('select * from big', [], { highWaterMark: 500 })) {
  if (ev.kind === 'row') write(ev.row);
}

// Stored procedure via RPC: return status + output params, keyed as given
const p = await conn.callProcedure('order_total', { id: 42, total: sql.Output(sql.Decimal(10, 2)) });
p.returnStatus; p.outputParams.total; p.resultSets;

// Prepared statement: compiled once on the server, run with new values; deallocated on close
await using ps = await conn.prepare('insert t (id, name) values (?, ?)');
await ps.query([1, 'a']); ps.parameters; ps.columns;
// Many rows, one round trip: a row count (or error, with its index) per row
const b = await conn.executeMany('insert t (id, name) values (?, ?)', [[1, 'a'], [2, 'b']]);
b.rowCounts; b.rowsRun; b.rowErrors;

// Cancel / timeout; the connection stays usable
const ac = new AbortController();
const q = conn.query("waitfor delay '00:01:00'", [], { signal: ac.signal, timeoutMs: 5000 });
ac.abort();   // sends ATTN; q rejects with code 'ECANCEL' once the server has stopped
await conn.cancel();   // the same for whatever is in flight
await conn.ping();     // a round trip that runs no SQL

// Transactions: commit on success, roll back on throw; tx.transaction() nests with a savepoint
await conn.transaction(async (tx) => { await tx.query('...'); }, { isolationLevel: 3 });
await conn.beginTransaction(); await conn.savepoint('a'); await conn.rollback({ savepoint: 'a' }); await conn.commit();
await conn.close();   // LOGOUT

// Pool: same request methods, plus acquire/withConnection/transaction
const pool = createPool({ host, user, password, max: 10 });
await pool.query('select 1');
await using held = await pool.acquire();   // released at the end of the scope
await pool.end();
```

Errors: one `AseError` class with a `code` (`ECONNECT`, `ETLS`, `ELOGIN`,
`ETIMEOUT`, `ECANCEL`, `ECANCEL_TIMEOUT`, `ESOCKET`, `ECLOSED`,
`EPROTOCOL`, `ECHARSET`, `EPARAM`, `ESERVER`, `ETRANSACTION`, `EPOOL_TIMEOUT`). Server errors (severity > 10) are a
`ServerError` subclass carrying `number`, `severity`, `state`, `procedure`,
`line`, `server`, all `messages` and the partial results. `query()` rejects
only after the response is drained to its final DONE, so the connection is
always reusable after a server error.

Observability (`src/diagnostics.ts`, D31): the `debug` connect option is a
function that hears `{ kind: 'packet', dir, bytes }` for every packet sent
and received (header included, as on the wire), `{ kind: 'token', token }`
for every server token as it is decoded (its values mapped as the
request's `types` say, D33), and `{ kind: 'state', from, to }`
for every change of session state. Unset, it costs one check per event. The
transport reports packets, the session tokens and states; an error the hook
throws is rethrown as an uncaught exception and the driver carries on.

```ts
import { captureTraffic } from 'sybase-ase-node/debug';

const capture = captureTraffic('session.jsonl');   // capture-proxy's JSONL
const conn = await connect({ ...options, debug: capture.hook() });
// ... then: node tools/capture-dump.mjs session.jsonl
```

`captureTraffic()` (`src/debug.ts`, the `sybase-ase-node/debug` entry
point) writes the packet events in the format `tools/capture-proxy.mjs`
writes, so our own traffic reads in `capture-dump.mjs`,
`capture-to-pcap.mjs` and the test helpers, and can be diffed against
jConnect's. For APM tools, `conn.query()` runs through the
`sybase-ase-node:query` diagnostics_channel **tracing channel**
(`tracing:sybase-ase-node:query:start`, `:end`, `:asyncStart`, `:asyncEnd`,
`:error`) while it has subscribers, with a `QueryTraceContext` of `{ sql,
connection, host, port, user, database, spid }` plus the `result` or
`error`. `callProcedure()`, `executeMany()` and prepared statements are
traced the same way. `execute()` and `ping()` aren't (#94): a stream
has no single result to report, and a ping is no query, so APM tools don't
see streamed queries.

## Repository layout

```
src/
  index.ts  connection.ts  pool.ts  config.ts  url.ts (sybase:// connection URLs)  errors.ts  result.ts
  diagnostics.ts (debug events, tracing)  debug.ts (sybase-ase-node/debug)
  util.ts (noop, errorMessage, plural: pure, so any layer may import it)
  check.ts (value checks: option names, timeouts, signals, integers)
  request-checks.ts (a request's arguments and options, for the connection and the pool)
  timeout.ts (within(): the driver's own bounded waits)  pool/ (DeferredExecution)
  protocol/ bytes/ packet.ts packet-reader.ts packet-writer.ts tokens/ requests/ login/ capabilities.ts
  types/    charset/  sql/  session/  transport/
test/
  unit/            pure tests (no server), including capture replays
  integration/     needs ASE (docker/), gated on ASE_HOST
  fixtures/captures/<client>/<scenario>.jsonl
tools/             capture-proxy.mjs, capture-to-pcap.mjs, capture-reference.sh, jdbc-capture/
docker/            docker-compose.yml + init for the test server
docs/              ARCHITECTURE.md, PLAN.md, TESTING.md, protocol/, research/
debug/             package.json stub resolving sybase-ase-node/debug without `exports`
```
