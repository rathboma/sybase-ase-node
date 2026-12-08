# 03 — Commands and the token stream (everything after login)

Status: research notes for implementers. Scope: TDS 5.0 as spoken by SAP/Sybase ASE 15/16
after a successful login: request tokens (language, RPC, dynamic SQL, cursors, options,
attention, bulk), and every token the server can send back. Login, packet framing and the
datatype encodings are covered by sibling documents in this directory; this document only
touches them where they change how the token stream must be parsed.

Everything marked **LIVE** was observed on the test server (ASE 16.0 SP03 PL02,
`EBF 27415`, `@@version` checked) with a small throw-away TDS client written for this
investigation, using little-endian client byte order, packet size 2048 and the request
capabilities listed in Appendix B. The experiment IDs (`L1`…`L16`) refer to Appendix A.
Packet captures of jConnect, jTDS and `isql` sessions taken during the same investigation are
cited as `CAP-jconnect`, `CAP-jtds`, `CAP-isql`.

## Citation conventions

| Tag | Source |
|-----|--------|
| `FS p.N` | Sybase "TDS 5.0 Functional Specification", v3.8 (Jan 2006), unofficial copy fetched from ondoc.logand.com; printed page number |
| `go-dblib/…:L` | `/home/user/refs/SAP_go-dblib` (SAP, Apache-2.0) |
| `go-ase/…:L` | `github.com/SAP/go-ase` @ `de57b1f`, cloned read-only for this review (the driver built on go-dblib) |
| `adonet/…:L` | `/home/user/refs/DataAction_AdoNetCore.AseClient/src/AdoNetCore.AseClient` (Apache-2.0) |
| `thda/…:L` | `/home/user/refs/thda_tds` (BSD-3) |
| `freetds/…:L` | `/home/user/refs/FreeTDS_freetds` (GPL/LGPL — consulted for facts only, nothing copied) |
| `LIVE Lnn` | experiment against the live ASE 16 server, see Appendix A |

---

## 0. Executive summary (decisions for the driver)

1. **Token parsing.** Every token except the five "row-like" ones (`ROW 0xD1`, `ALTROW 0xD3`,
   `PARAMS 0xD7`, `KEY 0xCA`, and anything else in `0xC0–0xDF`) is self-delimiting: its length
   is either implied by the token byte (fixed 1/2/4/8) or given by a 1-, 2- or 4-byte length
   prefix whose size is also implied by the token byte (§1.2). Implement that rule once and use
   it both to parse and to skip unknown tokens. Row-like tokens can only be decoded with the
   most recent format token (`ROWFMT/ROWFMT2`, `PARAMFMT/PARAMFMT2`, `ALTFMT`).
2. **Request the right capabilities** so ASE sends the modern tokens: request `TDS_WIDETABLE`
   (59) to get `ROWFMT2/PARAMFMT2` (otherwise output parameters arrive as the legacy
   `RETURNVALUE` token, LIVE L8), set response bit `TDS_RES_NO_TDSCONTROL` (67) to stop the
   per-result `CONTROL` token (LIVE L8), never set `TDS_RES_NOEED` (2) (otherwise you get the
   obsolete `ERROR/INFO` tokens without SQLSTATE, LIVE L8).
3. **Parameterized queries: use `TDS_LANGUAGE` + `PARAMFMT(2)` + `PARAMS`** (language status
   bit `0x01`), with a client-side rewrite of `?` placeholders into `@p1…@pN`. This is one
   round trip, works for parameters in any position, needs no server-side object, and is what
   jConnect does by default and what AdoNetCore does (§2, §4.6). Offer `TDS_DYNAMIC`
   prepare/execute only as an opt-in "prepared statement" API and **always** send the
   `create proc <id> as <sql>` form (a bare prepare is executed immediately, and a bare prepare
   containing `?` crashed the server task with SIGSEGV, LIVE L5). Use `TDS_DBRPC` for direct
   stored-procedure calls (return status + output parameters). ASE has no `sp_executesql`
   (LIVE L3).
4. **End of response** = the packet carrying the EOM status bit has been fully consumed; the
   last token is a `DONE` **or** `DONEPROC` without the `MORE` bit (both happen, LIVE L3/L5).
   Never wait for a specific DONE flavour.
5. **Rows-affected** only from `DONE/DONEINPROC/DONEPROC` tokens that carry `DONE_COUNT`
   (0x10); the count field is stale garbage otherwise (LIVE L1, L7).
6. **Transaction state.** Use the `DONE_INXACT` (0x04) bit. If you look at the 2-byte
   TranState field, ASE 16 uses 1 = in progress, 2 = committed/no tran, 3 = aborted (rolled
   back), 4 = statement aborted — which matches go-dblib's names but **not** the order printed
   in the spec / AdoNetCore (LIVE L2, §5.6).
7. **Cancel.** Send a header-only packet of type 6 (`TDS_BUF_ATTN`) with status `EOM|ATTN`.
   ASE 16 acknowledges with a normal response message (type 4, status EOM only, **no**
   `ATTNACK` header bit) whose last token is `DONE` with `DONE_ATTN` (0x20). It stops on a
   token boundary, so you can keep parsing and discard until that DONE. An attention sent when
   the connection is idle still produces exactly one ack message that must be consumed
   (LIVE L6). **The ack does not leave the connection in step**: afterwards ASE sometimes sends
   one more `DONE` nobody asked for, or throws the next request away and answers it with a bare
   `DONE` (LIVE L18). After every ack, send a probe whose answer is unmistakable and read until
   it is answered (§8.4).
8. **Streaming.** ASE only flushes when a packet is full or the request ends (LIVE L11), so
   row streaming granularity is one packet; plain language results + socket back-pressure are
   enough for a v1. Cursors (§9) and bulk copy (§10) can wait; for fast multi-row inserts the
   batched-parameter feature of `TDS_LANGUAGE` (status `0x05`) works and is cheap to implement
   (LIVE L13; `executeMany()`, §2.4).

---

## 1. Token stream fundamentals

### 1.1 Messages, packets and tokens

* A request or a response is a *message*: one or more packets, the last one flagged with the
  `EOM` (0x01) status bit (packet header details: see the framing document). Requests use
  packet type `TDS_BUF_NORMAL` (15); ASE answers with type `TDS_BUF_RESPONSE` (4) — LIVE, every
  experiment.
* The payload of all packets of a message is one continuous byte stream of tokens; a token
  (including a single row) may be split across packets (LIVE L6: 2048-byte packets split rows
  arbitrarily). The parser must be incremental: buffer bytes, attempt to decode the next token,
  and wait for more bytes when it is incomplete.
* The protocol is half-duplex: one request, then read the full response; requests cannot be
  pipelined (FS p.5). The single exception is the attention packet (§8), which may be sent while
  a response is still arriving.
* Several request tokens may be placed in one request message, e.g. `OPTIONCMD` followed by
  `LANGUAGE`; each gets its own DONE (LIVE L7: `DONE(MORE)` for the option, then the batch
  results). Only one `LANGUAGE`, one `DBRPC` and one `DYNAMIC` token are allowed per request
  (FS p.193, p.208, p.233). ASE 16 refused capability `TDS_REQ_MSTMT` (4) (Appendix B).
* All multi-byte integers inside tokens (lengths, counts, statuses, data) use the byte order the
  client announced in the login record, not network order (FS p.74). ASE honours this for
  `OPTIONCMD` arguments too, despite the spec claiming XDR (LIVE L7: a big-endian textsize from a
  little-endian client was read byte-swapped). jConnect logs in big-endian, our probe used
  little-endian (CAP-jconnect: `DONE` statuses appear as `00 01`).

### 1.2 Length classes encoded in the token byte

The token value itself tells how long the token is (FS p.9–10; same rule implemented in
`adonet/Token/CatchAllToken.cs:52-90`):

| Bit pattern | Range examples | Length rule |
|---|---|---|
| `110x xxxx` | `0xC0–0xDF` (`KEY 0xCA`, `ROW 0xD1`, `ALTROW 0xD3`, `PARAMS 0xD7`) | **No length.** Content is described by the last format token. Cannot be skipped blindly. |
| `xx11 00xx` | `0x30-0x33`, `0x70-0x73` (`LOGOUT 0x71`), `0xB0-…`, `0xF0-…` | fixed **1** byte |
| `xx11 01xx` | `0x34-0x37`, `0x74-…` | fixed **2** bytes |
| `xx11 10xx` | `0x78 OFFSET`, `0x79 RETURNSTATUS` | fixed **4** bytes |
| `xx11 11xx` | `0x7C PROCID`, `0xFD DONE`, `0xFE DONEPROC`, `0xFF DONEINPROC` | fixed **8** bytes |
| `1000 xxxx`, `1010 xxxx`, `1110 xxxx` (and not fixed) | `0x80–0x8F`, `0xA0–0xAF`, `0xE0–0xEF` | 2-byte length follows |
| `0010 00xx`, `0110 00xx` | `0x20–0x23`, `0x60–0x63` | 4-byte length follows |
| `0010 01xx`, `0010 10xx`, `0110 01xx`, `0110 10xx` | `0x24–0x2B`, `0x64–0x6B` (`MSG 0x65`) | 1-byte length follows |
| `0x10` (`CURDECLARE3`) | — | exception: 4-byte length (spec page for the token, FS p.127; `adonet/Token/CatchAllToken.cs:54`) |
| anything else | `0x00–0x0F`, `0x11–0x1F`, `0x40–0x5F`, `0x90–0x9F`… | undefined → protocol error, close the connection |

Notes:

* The classes are disjoint (no value matches two rules), so the order of the checks does not
  matter; a value matching none of them is a protocol error.
* The spec text on p.10 wrongly says `KEY` belongs to the `1010xxxx` group and `ROW/ALTROW/PARAMS`
  to `1110xxxx`; by value they are all `110xxxxx` (no length).
* Always advance by the declared length even if your decoder consumed fewer bytes (servers may
  append fields; FreeTDS also discards trailing bytes of message tokens, `freetds/src/tds/token.c`
  around the message reader). Treat "declared length shorter than decoded" as a protocol error.

### 1.3 Master token table

Dir: `C→S` client to server, `S→C` server to client. "ASE 15/16" says whether a current ASE
sends/accepts it; "seen" means observed LIVE in this investigation.

| Hex | Name | Dir | Length | ASE 15/16 | Notes |
|---|---|---|---|---|---|
| `0x10` | CURDECLARE3 | C→S | 4-byte (exception) | accepted | scrollable/extended cursor declare (FS p.127) |
| `0x20` | PARAMFMT2 | both | 4-byte | **seen** (S→C whenever WIDETABLE negotiated; C→S accepted) | status field 4 bytes (FS p.289). Spec also lists `COLINFO2 = 0x20` (FS p.75/109) — a clash; never observed, ignore |
| `0x21` | LANGUAGE | C→S | 4-byte | yes | §2 |
| `0x22` | ORDERBY2 | S→C | 4-byte | not seen (ORDERBY used even with WIDETABLE, LIVE L9) | 2-byte column numbers |
| `0x23` | CURDECLARE2 | C→S | 4-byte | accepted | |
| `0x2A` | COLFMTOLD | — | 1-byte | no | obsolete |
| `0x60` | DEBUGCMD | — | 4-byte | no | obsolete |
| `0x61` | ROWFMT2 | S→C | 4-byte | **seen** (default with WIDETABLE) | §5.1 |
| `0x62` | DYNAMIC2 | both | 4-byte | **seen** (ACK comes back as DYNAMIC2 if request used it, LIVE L5) | FreeTDS defines it as 0xA3 (`freetds/include/freetds/proto.h:87`), copied from an erroneous list in FS p.17; 0x62 is correct (FS p.75, p.213, LIVE) |
| `0x63` | OPTIONCMD2 | — | 4-byte | reserved | |
| `0x65` | MSG | both | 1-byte | login security handshake; HA/migration | §11.1 |
| `0x71` | LOGOUT | C→S | fixed 1 (`0x00`) | yes | server answers `DONE`, then closes (FS p.255, CAP-jtds) |
| `0x78` | OFFSET | S→C | fixed 4 | only if offsets option set | keyword(2)+offset(2), FS p.271 |
| `0x79` | RETURNSTATUS | S→C | fixed 4 | **seen** | signed int32 |
| `0x7C` | PROCID | — | fixed 8 | no | TDS 4.x, obsolete |
| `0x80` | CURCLOSE | C→S | 2-byte | yes | |
| `0x81` | CURDELETE | C→S | 2-byte | yes | |
| `0x82` | CURFETCH | C→S | 2-byte | **seen** | |
| `0x83` | CURINFO | both | 2-byte | yes | |
| `0x84` | CUROPEN | C→S | 2-byte | **seen** | |
| `0x85` | CURUPDATE | C→S | 2-byte | yes | |
| `0x86` | CURDECLARE | C→S | 2-byte | **seen** | |
| `0x87` | CURINFO2 | both | 2-byte | if scroll caps, no CURINFO3 | |
| `0x88` | CURINFO3 | both | 2-byte | **seen** (with `TDS_REQ_CURINFO3` 86) | |
| `0xA0` | COLNAME | S→C | 2-byte | no (TDS 4.x) | replaced by ROWFMT (FS p.19) |
| `0xA1` | COLFMT | S→C | 2-byte | no (TDS 4.x) | |
| `0xA2` | EVENTNOTICE | S→C | 2-byte | not expected (no registered procedures in ASE; `sp_reg*` absent, LIVE) | §11.2 |
| `0xA4` | TABNAME | S→C | 2-byte | **seen** (`for browse`) | |
| `0xA5` | COLINFO | S→C | 2-byte | **seen** (`for browse`) | |
| `0xA6` | OPTIONCMD | both | 2-byte | **seen** | §7.2 |
| `0xA7` | ALTNAME | S→C | 2-byte | **seen** (COMPUTE) | |
| `0xA8` | ALTFMT | S→C | 2-byte | **seen** | |
| `0xA9` | ORDERBY | S→C | 2-byte (= #cols) | **seen** for every `order by` | |
| `0xAA` | ERROR | S→C | 2-byte | **seen only with `TDS_RES_NOEED`** | TDS 4.x message token |
| `0xAB` | INFO | S→C | 2-byte | **seen only with `TDS_RES_NOEED`** | |
| `0xAC` | RETURNVALUE | S→C | 2-byte | **seen when WIDETABLE not negotiated** | output params, legacy form |
| `0xAD` | LOGINACK | S→C | 2-byte | login only | |
| `0xAE` | CONTROL | S→C | 2-byte | **seen** after every ROWFMT unless response cap 67 set | |
| `0xAF` | ALTCONTROL | — | 2-byte | never implemented (FS p.19) | |
| `0xCA` | KEY | both | **none** (per ROWFMT) | cursor updates | |
| `0xD1` | ROW | S→C | **none** | **seen** | |
| `0xD3` | ALTROW | S→C | **none** (id + values) | **seen** | |
| `0xD7` | PARAMS | both | **none** | **seen** | |
| `0xE0` | RPC | C→S | 2-byte | obsolete; use DBRPC | inline param encoding, 64K limit (FS p.293) |
| `0xE2` | CAPABILITY | both | 2-byte | login only | |
| `0xE3` | ENVCHANGE | S→C | 2-byte | **seen** | ASE refuses it from a client (`adonet/Internal/InternalConnection.cs:294` comment) |
| `0xE5` | EED | S→C | 2-byte | **seen** | §6 |
| `0xE6` | DBRPC | C→S | 2-byte | yes | §3 |
| `0xE7` | DYNAMIC | both | 2-byte | yes | §4 |
| `0xE8` | DBRPC2 | C→S | 2-byte | yes with `TDS_REQ_DBRPC2` (87) | 2-byte name length |
| `0xEC` | PARAMFMT | both | 2-byte | **seen** (EED extra data, narrow sessions) | |
| `0xEE` | ROWFMT | S→C | 2-byte | **seen** without WIDETABLE or with `TDS_RES_NOXNLDATA` | go-dblib reads a 4-byte length here (`go-dblib/tds/packageRowFmt.go:26`) — a bug, masked because it always negotiates wide tables |
| `0xFD` | DONE | S→C | fixed 8 | **seen** | §5.5 |
| `0xFE` | DONEPROC | S→C | fixed 8 | **seen** | |
| `0xFF` | DONEINPROC | S→C | fixed 8 | **seen** | |

Tokens a client must be able to *parse* on ASE 15/16 (sent by default or by common SQL):
`ROWFMT2, ROWFMT, ROW, CONTROL, ORDERBY, ALTNAME, ALTFMT, ALTROW, TABNAME, COLINFO, PARAMFMT2,
PARAMFMT, PARAMS, RETURNSTATUS, RETURNVALUE, EED, ENVCHANGE, OPTIONCMD, DYNAMIC(2), CURINFO*,
DONE, DONEPROC, DONEINPROC`. Everything else can go through the generic skipper; an unknown
token in the no-length class is fatal (close the socket — there is no way to resynchronise),
which is also what FreeTDS does for unknown markers.

### 1.4 Format state ("which format describes this ROW?")

* `ROWFMT`/`ROWFMT2` sets the *current row format*; every following `ROW` (and `KEY` sent by
  the server) is decoded with it until the next row format. It also starts a new result set.
* `PARAMFMT`/`PARAMFMT2` sets the *current parameter format* for following `PARAMS` tokens.
  Keep it separate from the row format: output parameters, EED extra data and returned
  parameters all use PARAMFMT and arrive between result sets (LIVE L1, L3).
* `ALTFMT` formats are kept per compute id (`ALTROW` carries the id) and remain valid for the
  rest of the current result set; several compute clauses = several ALTFMTs (FS p.79).
* A `PARAMS` token may legally repeat after one PARAMFMT (FS p.291, observed for batched
  parameters LIVE L13).
* The server re-sends the row format for every result set, including each `select` inside a
  procedure. Prepare-time metadata from `DYNAMIC PREPARE` differs from execute-time metadata
  (`usertype` 0 vs 7 for an int, LIVE L5) — always decode with the format that precedes the rows.
* go-dblib attaches the previous package to each new one to resolve formats
  (`go-dblib/tds/packageParams.go:34`); AdoNetCore passes "previous format token" through the
  reader (`adonet/Internal/TokenReader.cs:55-73`).

---

## 2. Language commands (`TDS_LANGUAGE`, 0x21)

### 2.1 Layout

```
0x21 | Length:u32 | Status:u8 | text bytes (Length-1 bytes, connection charset)
```

* `Length` counts the status byte plus the text (FS p.233; `adonet/Token/LanguageToken.cs:20-21`,
  `go-dblib/tds/packageLanguage.go` write path).
* Status bits: `0x01` = parameters follow as `PARAMFMT|PARAMFMT2` + `PARAMS` (FS p.233);
  `0x04` = `TDS_LANG_BATCH_PARAMS`, several PARAMS rows follow, the batch is executed once per
  row (needs request capability `TDS_REQ_LANG_BATCH` 99; `go-dblib/tds/packageLanguage.go:17`;
  LIVE L13). It goes with `0x01`: the status sent is `0x05`, as jConnect 7's `executeBatch()`
  sends it (LIVE 2026-12-04). `0x00` = plain text. What a batch may hold and how it is
  answered: §2.4.
* The text may contain any number of T-SQL statements; there is no `go` separator at protocol
  level. An empty or whitespace-only text returns a bare `DONE(FINAL)` (LIVE L1).

### 2.2 Parameters with a language command

Wire form (client): `LANGUAGE(status=0x01)` `PARAMFMT` (or `PARAMFMT2`) `PARAMS`, all in the same
request. ASE treats every described parameter as an implicitly declared local variable of the
batch, named exactly as in PARAMFMT. LIVE L4 established the rules:

| Rule | LIVE result |
|---|---|
| Names must include the leading `@` and match the SQL text case-sensitively | `p1` or `@p1` vs `@P1` → error 3801 |
| Unnamed parameters bind to the batch's undeclared variables in the order they first appear | `select @p1 as a, @p0 as b` with unnamed (1, 2) gave a = 1, b = 2; a `declare`d variable is skipped. One more unnamed parameter than such variables is error 3801 ("no host variable corresponding to … ''"); so is one when the text has none (M5.2, LIVE; jConnect and jTDS send unnamed parameters) |
| **Every** parameter sent must be referenced in the text | an extra unused `@p2` → error 3801, whole batch rejected |
| The SQL must not `declare` the same name again | error 3801 |
| Parameters are ordinary variables: usable in several statements, assignable (`set @p1 = 9`) | works |
| `?` is **not** understood in language text | error 102 "Incorrect syntax near '?'" |
| A parameter flagged `TDS_PARAM_RETURN` (status `0x21` with NULL) | declared, and keeps a non-NULL value (M5.3, LIVE, 16.0 and 15.7; an earlier probe saw error 137). But 16.0 reads a NULL flagged so as 0 for an int and 255 NUL bytes for a varchar, and has then misread the parameters after it (severity 18 "Type '0' not implemented"); 15.7 reads NULL. A language command returns no output parameters anyway: the driver refuses `output` in `query()` (`EPARAM`, D38) |
| Can be passed to a procedure, including as `output` (`exec p @b = @n output`) | works; the output comes back as PARAMFMT2/PARAMS named after the procedure's formal parameter |
| Number of parameters | 2049 accepted in one PARAMFMT, and 65 535 (the most the 2-byte count can say) in one PARAMFMT2: INTN parameters summed by 66 statements. Slow, though: the time grows faster than the count (2 000 in 0.1 s, 40 000 in 54 s, 65 535 in about 2 minutes). With one statement per parameter, 65 535 ran out of procedure cache (error 701, the batch rejected); that limit is the batch's size, not the count. One expression of many terms runs out of stack ("used too much stack space"): 1 000 `@pN` summed in one `select` fail on 15.7 and work on 16.0, which fails at 5 000; 100 to a statement, 5 000 work on both (M5.3) |
| Both PARAMFMT and PARAMFMT2 are accepted from the client | works |
| The declared length doesn't bound a parameter | a VARCHAR declared `maxlen 3` carrying 6 bytes arrived whole, and the variable has its value's length whatever was declared (02 §3.9) |
| A NULL parameter keeps its type | a VARCHAR NULL can't go into a numeric column (error 257); the driver sends an untyped NULL as VARBINARY (02 §3.16) |

Consequences for the driver:

* Rewrite `?` to `@p1…@pN` outside string literals, quoted identifiers and comments (FreeTDS
  does the same with `@P1…` at `freetds/src/tds/query.c:224-268`; AdoNetCore with `@p0…` at
  `adonet/Internal/NamedParametersExtensions.cs:131-162`; jConnect with `@p0…`, CAP-jconnect).
  The driver does it in `src/sql/placeholders.ts` (D36), `:name` too.
* Every parameter sent must be referenced. The driver rejects a named value the text doesn't
  use (`EPARAM`) rather than dropping it: it is mostly a placeholder written inside a literal.
* Parameter types are chosen by the client (no server-side inference) — the type mapping
  (including the type to declare for a `null` value) lives in the datatypes document.
* No output parameters through language params; use `exec … output` with a procedure (values
  come back as PARAMFMT/PARAMS), or DBRPC.

How ASE 16.0 splits a batch into code, literals and comments, which the rewriting has to match
(LIVE, isql and the driver):

| Text | ASE reads it as |
|---|---|
| `'it''s'` | a string; `''` is a quote. A backslash escapes nothing: `'a\'` is `a\` |
| `"x""y"` | a string (`quoted_identifier` off) or an identifier (on); `""` is a double quote |
| `[a]]b]` | the identifier `a]b`, whatever `quoted_identifier` says; `'` and `--` inside are part of it |
| `select 1--2` | `select 1`: `--` starts a comment with or without a space after it |
| `-- c` + `\r` + `select 2` | one comment: only `\n` ends it (and a form feed doesn't) |
| `/* a /* b */ c */` | one comment: block comments nest |
| `/* it's */`, `/* '*/' */` | quotes mean nothing in a comment, so the first `*/` ends the second one |
| `select 1 /* x` | error "Missing end comment mark" |
| `lbl:select 1` | a label, then `select 1` |
| `select 1, :b`, `lbl :select 1`, `[lbl]:select 1`, `exec sp_who :x` | error 102 "Incorrect syntax near ':'": only a word right before it makes a `:` a label |

### 2.3 Response shape (LIVE L1)

```
select 1 as a  select 'two' as b, 3 as c  print 'hello'  select name from sysdatabases where dbid<3
  ROWFMT2  ROW  DONE(MORE|COUNT,1)
  ROWFMT2  ROW  DONE(MORE|COUNT,1)
  EED(msg 0, class 10, "hello")  DONE(MORE)          <- print is its own statement
  ROWFMT2  ROW ROW  DONE(COUNT,2)                     <- final: no MORE
```

* Every executed statement produces a `DONE` — including `print`, `set …`, `if …`, DDL; a
  declaration does not (LIVE L1, L7). So DONE tokens do not map 1:1 to user-visible statements.
* `set nocount on` clears the `DONE_COUNT` bit but the count field is still filled (LIVE L1).
* Batched parameters (status `0x05`): one `DONE(MORE|COUNT)` per parameter row, the last without
  MORE (LIVE L13). Errors and the rest: §2.4.

### 2.4 Batched parameters (`executeMany()`, LIVE 2026-12-04, 16.0 SP03 and 15.7 ESD#1)

Request: `LANGUAGE(status 0x05)` + one `PARAMFMT` + one `PARAMS` per row, granted request
capability 99. One format serves every row, so each column's format must hold every row's value
(the driver widens only where no value changes: ints to the smallest covering int, untyped
ints and floats to float, char to the longest varchar, and so on; `src/types/param-batch.ts`,
D47). Mind what the server does with a value's own format: `numeric(5,3)` 1.239 into a
`numeric(5,2)` column fails its row (3624, truncation, below), where a float 1.239 is rounded.

What the text may be: **one DML statement** (insert, update, delete).
Anything else, two statements, a `select`, `exec`, is error 16816 and one `DONE(ERROR)` for the
whole request. A syntax error (102) is the same. BLOB parameters (text, image, unitext) run
row 0, then error 16817 stops the batch: the driver refuses them before sending.

Response, per row, all `DONE` (statements of a trigger come inside the row as `DONEINPROC`):

| Row outcome | Tokens | Later rows |
|---|---|---|
| ran | `DONE(MORE\|COUNT, n)`; the last row's DONE has no MORE | run |
| failed, statement-level (2601 duplicate key, 548 check, 546 foreign key, 515 NULL) | `EED(status FOLLOWS)` `DONE(MORE)` (closes the EED's extra data: it ends no row), `EED 3621` "Command has been aborted", `DONE(MORE\|ERROR\|COUNT, 0)` | run |
| failed, with messages of severity 10 only (3624 numeric truncation under `arithabort numeric_truncation`, 3606 overflow under `arith_overflow off`) | `EED 3624` `EED 3621`, then the row's `DONE(MORE\|COUNT, 0)`, no ERROR bit: the 3621 says it failed | run |
| failed, batch-aborting (249 conversion, 247/3606 overflow) | `EED` `DONE(ERROR)` final, no COUNT; an open transaction is rolled back | not run |
| compile error after binding (208 no table, 207 no column, 257 implicit conversion) | `DONE(MORE\|ERROR)` with no COUNT and no 3621, then a final `DONE`, or `EED 16817` `DONE(ERROR)` | not run |
| a trigger's `raiserror` | the error inside the row, which still ran and counts | run |
| a trigger's `rollback transaction` | the trigger's `DONEINPROC`s go from TranState 1 to 3, then the row's `DONE` (no COUNT, TranState 3) is final; no message at all | not run |
| an error inside a trigger's statement (a duplicate key in the table it inserts into) | the EED and 3621 inside the row, then a final `DONE` with no ERROR and no COUNT | not run |
| syntax error (102), anything but one DML statement (16816) | one `DONE(ERROR)`, as a batch-aborting error in row 0 gives: told apart by the error (severity 15, or 16816) | none ran |

* `set nocount on` drops every COUNT bit: the counts are unknown (the driver reports -1).
* The DONE's TranState carries over from the request before, so it can't tell a compile
  error from a row that failed; the missing COUNT and 3621 can. The first statement after a
  rollback still says 3 (LIVE): a rollback in a trigger shows as 1 (in its `DONEINPROC`s) going
  to 3 within the row.
* A row-level failure does not roll back an open transaction; a batch-aborting one does.
* **ASE 16.0 SP03 ends the session when the first row of a request has a NULL numeric or
  decimal parameter** (LIVE 2026-12-08): EED 5702 "ASE is terminating this process" and a
  stack trace in `comnb_numtonum` under `tdsrecv__process_batchparam` in the errorlog, a
  one-row request included. The PARAMFMT is fine (NUMN, maxlen 6, precision 10, scale 2,
  NULL_ALLOWED) and the value is length 0, as in `query()`, which works. The same NULL in a
  later row of the request, and NULLs of other types (int, money, datetime, varchar, float)
  in the first, are fine. 15.7 ESD#1 has no such bug. On 16.0 and later the driver starts a
  request at such a row with its NULL numeric parameters described as `INTN(4)` (a NULL is
  the same byte), holding the rows after it that are NULL there too, so a mostly-NULL
  column still batches; the request stays batched, so 16816 and compile errors behave as
  for any other row (`packBatch`, `src/session/batch.ts`). The INTN type shows where the
  parameter is in an expression rather than a column value: `isnull(?, 1.25)` is typed
  from the int there (16.0: 241 scale error, which aborts the batch), and a NULL int goes
  into a varchar column where a NULL numeric gets 257.
* A request of one row can't tell a compile error after binding (208, 207, 257) from an
  aborting error in its row: both are one `DONE(ERROR)` (LIVE). The driver reports it as the
  row's error.
* **ASE 15.7 reads the packets after a stopped batch as new requests.** When a batch that
  spans several packets stops (an aborting error, a trigger's rollback), 15.7 drops the rest
  of the packet it was reading and parses each later packet of the request as a request of
  its own, from its first byte: usually error 1622 "Type '76' not implemented" (that byte in
  hex) + `DONE(ERROR)`. But if row data at a packet's start reads as a `LANGUAGE` token, its
  text **runs as SQL** (LIVE: an `insert` laid out in a string value ran). 16.0 SP03 discards
  the rest. So the driver never lets rows follow a packet boundary: a request fits in one
  packet, or holds one row (whose own data the server always reads whole, LIVE). A compile
  error is found before row 0's data is read, but that data is still read: a one-row request
  of many packets is safe either way (LIVE, 15.7).
* **ASE 15.7 ESD#1 kills the session when row 0 aborts the batch.** A batch-aborting error in
  the first row of a request (249, 247, 3606), whatever the request's size, gives `EED 249`, `EED 21` "WARNING -
  Fatal Error 706", `EED 5702` "ASE is terminating this process" and the server closes the
  connection part-way through the response. jConnect 7's `executeBatch()` gets the same, so it
  is a server bug. Row 1 or later aborting, and statement-level failures in row 0, are fine;
  16.0 is fine throughout. As the driver's requests are one packet each, on 15.7 the first row
  of any of them can be the one.

---

## 3. Remote procedure calls (`TDS_DBRPC` 0xE6 / `TDS_DBRPC2` 0xE8)

### 3.1 Layout

```
DBRPC : 0xE6 | Length:u16 | NameLen:u8  | name | Options:u16      (FS p.193)
DBRPC2: 0xE8 | Length:u16 | NameLen:u16 | name | Options:u16      (FS p.195)
then, if Options has TDS_RPC_PARAMS: PARAMFMT|PARAMFMT2, PARAMS
```

* Options: `0x0001 TDS_RPC_RECOMPILE`, `0x0002 TDS_RPC_PARAMS` (FS p.193;
  `adonet/Token/DbRpcToken.cs:14-18`). Both accepted LIVE (L3).
* DBRPC is used when request capability `TDS_REQ_PARAM` (9) is granted; DBRPC2 only if
  `TDS_REQ_DBRPC2` (87) is granted and the name exceeds 255 bytes (FS p.195 advises against
  DBRPC2 otherwise because gateways may not handle it). ASE 16 and 15.7 granted both (Appendix
  B), and DBRPC2 + PARAMFMT2 worked (LIVE L3). A 255-byte name went as DBRPC, a 266-byte
  `tempdb.dbo.<255 bytes>` as DBRPC2 (LIVE, M5.4). The driver sends DBRPC2 only past 255
  bytes, and refuses such a name (`EPARAM`) when bit 87 wasn't granted.
* The name is resolved like `exec <name>` (current database first, `sp_` names also in
  `sybsystemprocs`); `db.owner.proc` and `db..proc` work (LIVE, M5.4). It is never parsed as
  SQL: `p; drop table x --` is a procedure nobody has (2812).
* The obsolete `TDS_RPC` (0xE0) carries parameters inline and has a 64 KB limit (FS p.293–295);
  do not implement it.

### 3.2 Parameters

* Each parameter is one PARAMFMT entry: name (`@name` or empty), status, usertype, datatype,
  type info, locale. Status bits (FS p.286): `0x01 TDS_PARAM_RETURN` (output), `0x08
  TDS_PARAM_COLUMNSTATUS`, `0x20 TDS_PARAM_NULLALLOWED`.
* Named and positional (empty name) parameters both work (LIVE L3). jConnect sends positional
  parameters (CAP-jconnect: `sp_mda`, `capture_p`); AdoNetCore sends names
  (`adonet/Internal/FormatItem.cs` writer) and matches output values back by name.
* Parameters that have defaults may be omitted (LIVE L3: a positional call without the trailing
  `@c` used its default 7). A parameter sent, even NULL, replaces the default. Positional
  parameters past the procedure's last are ignored without a word (LIVE, M5.4).
* Names must have their `@` (`o` for `@o` is error 201, "expects parameter @o") and match the
  procedure's as the sort order compares them: case-sensitively on the binary-sorted test
  servers (`@A` for `@a` is 201). A missing parameter is 201 too, with `RETURNSTATUS(-6)` and
  nothing run (LIVE, M5.4).
* Flagging a parameter output (`TDS_PARAM_RETURN`) that the procedure doesn't declare `output`
  is error 276 and the call is rejected, nothing run. A parameter declared `output` but not
  flagged is an input and doesn't come back (LIVE, M5.4).
* The value sent for an output is its input: `@c = 100` flagged output with `select @c = @c +
  1` came back 101 (LIVE, M5.4).
* RPC parameters are converted to the procedure's types, but not from a varchar to a number
  (`'5'` for an `int` is error 257); a bigint value too big for an `int` is 247, and a NULL for
  a `bit` (which is never NULL) is 245, as input or output (LIVE, M5.4, 16.0 and 15.7). An
  untyped NULL (VARBINARY) goes into int, datetime and numeric parameters. Ints, floats, money
  and dates of any width convert right, named or positional.
* **ASE 16.0 SP03 PL02 misreads a *named* NUMN or DECN parameter whose precision or scale
  differs from the procedure's** (LIVE, M5.4 review; `procedure deferred compilation` 1, the
  default). In a procedure that inserts the parameter into a table and reads it back by
  `@@identity`, a `@t = 1.5` sent as DECN(2,1) to `@t numeric(10,2)` was stored as
  `644245094.40` (its bytes taken at the column's precision), `1.5` as DECN(12,4) as `150.00`;
  `@t` itself read at the sent type (`1.5000`). A precision only larger (DECN(38,2)), or an
  output declared (38,4) for a `numeric(10,2)`, killed the server task (error 222 severity 20 or
  SIGSEGV), leaving an "infected" process that holds its locks until the server restarts. The
  misreading stays in the procedure's cached plan: later calls, from any client, a language
  `exec p 3.25` included, read `@t` at the first call's type (241, or wrong values) until the
  procedure is recompiled; `recompile` on the call doesn't help. **Positional** parameters
  convert right whatever their size, inputs and outputs, and so do named ones at the declared
  size; 15.7 ESD#1 converts right in every case. Simpler procedures (no `@@identity` read)
  converted right named too. So the driver sends no *named* numeric or decimal at a size the
  caller didn't give: in a call it refuses one without a precision (`EPARAM`), and a bigint
  past 64 bits (NUMN at its own precision), D39. A positional input goes at the value's own
  size, as jConnect's CallableStatement sends it (LIVE 2026-12-08: `[Decimal '1.5']` into a
  fresh `@t numeric(10,2)` procedure of that shape, as its first call, stored 1.50 on 16.0 and
  15.7, and `exec p 3.25` afterwards read 3.25); one the procedure's type can't hold is the
  server's error, not a rounding: `'1.555'` into `numeric(10,2)` is 241, `'123456789012.5'`
  247 (LIVE, 16.0 and 15.7). An output still needs its size, as its format
  bounds what comes back. A caller that names a size other than the procedure's is still
  exposed on 16.0.
* An output parameter's format bounds what comes back (LIVE, M5.2, M5.4): `varchar(5)` and
  `univarchar(5)` outputs of a procedure that set 60 and 30 characters came back as 5, a
  VARCHAR(255) for a 600-byte `varchar(1000)` as 255 bytes, silently; a `CHAR(255)` for a
  `char(10)` came back as 10 (the variable's padding, not the format's). A NULL
  `numeric(38,0)` output assigned `12.34` is error 241 (scale) and a `numeric(2,1)` one error
  247 (overflow), the value then NULL; `numeric(38,10)` returned it at scale 10 (positional;
  named, a size other than the procedure's is unsafe on 16.0, below). A LONGCHAR or LONGBINARY
  output declared 2³¹-1 comes back declared 16 384 (32 768 for a utf8 session on the iso_1
  server, LIVE review) and whole: 600 bytes, 16 384 of a `varchar(16384)`, 16 384 `é` as
  16 384 characters. So the driver declares a char or binary output that has no length as
  LONGCHAR/LONGBINARY 2³¹-1, requires a numeric or decimal one to give its precision, and
  declares a bit output with no value as BIT 0 (D39).
* A `text`, `unitext` or `image` **output** parameter comes back as a LOB locator (BLOB 6/7/8,
  24 bytes, 02 §3.14), not its value, whatever the call declared: a BLOB 3 format got a 24-byte
  locator for 5 and for 100 000 bytes, and a VARCHAR format was error 206 "Operand type clash:
  TEXT_LOCATOR is incompatible with VARCHAR" (LIVE, M5.4, 16.0 and 15.7). Until the driver
  reads locators it refuses such outputs (`EPARAM`, D39).
* A **BLOB parameter** (02 §3.13) needs, in a procedure call, the usertype of the LOB type it
  stands for: **19 (text) for blob type 3, 20 (image) for 4, 36 (unitext) for 5**. With usertype
  0, which a language command needs, 16.0 answers error 3805 "The token datastream length was
  not correct" (and then `DONE(ERROR)`, `RETURNSTATUS(-6)`, `DONE`), and 15.7 **drops the
  connection**; a NULL BLOB of usertype 0 desyncs the stream. A language command refuses the LOB
  usertypes (3811, severity 18). With them, 1 MB went into `text`, `image` and `unitext`
  parameters on 16.0 and 15.7; into a `varchar(16384)` parameter a BLOB is 257, while a
  LONGCHAR is cut to 16 384 bytes there as everywhere (LIVE, M5.4; AdoNetCore sets 36 for its
  unichar BLOBs in procedure calls, `adonet/Internal/FormatItem.cs`).

### 3.3 Response (LIVE L3, proc `p_probe @a int, @b varchar(20) output, @c int = 7 output`)

```
DONEINPROC(MORE|COUNT|0x40)                         select @b = ...
ROWFMT2 ROW DONEINPROC(MORE|COUNT|0x40)             select @a, @c
DONEINPROC(MORE|0x40)                               if ...
EED(msg 0 "in proc", proc='p_probe', line 6) DONEINPROC(MORE|0x40)   print
DONEINPROC(MORE|COUNT|0x40) DONEINPROC(MORE|COUNT|0x40)
RETURNSTATUS(42)
PARAMFMT2(@b status 0x01, @c status 0x21)  PARAMS('out5', NULL)       <- output params only
DONE(status 0x0000, count=1)                        <- final token is DONE, not DONEPROC
```

* Statements inside the procedure end with `DONEINPROC`; ASE sets bit `0x40` on **every**
  DONEINPROC (LIVE L1, L3, L5). The spec calls 0x40 `DONE_EVENT` (FS p.198) and go-dblib follows
  (`go-dblib/tds/packageDone.go:25`); thda calls it `doneProcCount` (`thda/messages.go:536`).
  Do not interpret 0x40 on DONEINPROC as an event notification.
* `RETURNSTATUS` comes after the last statement, before the output parameters (also when the
  proc is executed from a language batch). It is the procedure's `return` value (0 if none).
* Output parameters: one `PARAMFMT2` + one `PARAMS` holding only the parameters flagged as
  output, in the procedure's **declaration order, whatever the call's order** (LIVE, M5.4: `@D,
  @c, @b` sent, `@b, @c, @D` returned). Names are echoed as the call sent them if it used names,
  empty otherwise (LIVE L3, L4). Their status has `TDS_PARAM_RETURN`, plus `0x20` for a NULL
  declared nullable. Their format is the call's (a VARCHAR(255) came back VARCHAR(255) for a
  `varchar(20)`), except that a non-NULL INTN came back INT4 and a LONGCHAR 2³¹-1 as 16 384.
  The driver keys them back by name, or for positional parameters by position among those it
  flagged (D39).
* Without the `TDS_WIDETABLE` capability, ASE 16 sends output parameters as one `RETURNVALUE`
  (0xAC) token per parameter instead (LIVE L8: `02 '@b' 01 usertype=2 0x27 maxlen=255 len=4
  'out5'`), even though `TDS_RES_NOPARAM` was not set. Setting `TDS_RES_NOPARAM` (3) did *not*
  switch to RETURNVALUE when wide tables were on (LIVE L8). Support both forms. Layout after
  the u16 length: `u8` name length + name, `u8` status, `i32` usertype, `u8` datatype, the
  type information, then the value as PARAMS carries it, and **no locale** (LIVE, M5.4, 16.0
  and 15.7: `@c` came back `02 4063 01 07000000 38 65000000`, INT4 101). Without WIDETABLE a
  char output declared LONGCHAR came back as VARCHAR cut to 255 bytes with warning 9558 on 15.7,
  and on 16.0 under tdsprobe's capabilities; under the driver's capabilities less WIDETABLE,
  16.0 returned a RETURNVALUE LONGCHAR(300) whole (LIVE, M5.4 review).
* The **top-level RPC ends with `DONE`** (status 0, count echoes the last statement, no COUNT
  bit); nested procedures end with `DONEPROC(MORE|PROC)` (LIVE L3 `p_outer`). The spec says
  procedures end with DONEPROC (FS p.199/203) — not what ASE 16 does for the outermost RPC.
* Procedure not found: `EED 2812` + `RETURNSTATUS(-6)` + `DONE(ERROR)` (LIVE L3).
* An error inside the procedure (`raiserror`) yields `EED` + `DONEINPROC(MORE|ERROR|0x40)` and
  execution continues (LIVE L3); the outputs and the `return` status come back as usual. A
  duplicate key inside a procedure: `EED 2601` (status 1) + PARAMFMT + PARAMS (the EED's extra
  data, §6.1) + `DONE(MORE)`, then `EED 3621` + `DONEINPROC(ERROR)`, and the procedure goes on
  to its RETURNSTATUS and output parameters (LIVE, M5.4).
* An error that aborts the procedure (a conversion error, 249): `EED` + `RETURNSTATUS(-6)`
  **before** `DONEINPROC(MORE|ERROR|0x40)`, then the final `DONE`, and no output parameters
  (LIVE, M5.4).
* An error copying an output back (241, a scale too small): `RETURNSTATUS` (the procedure's),
  `EED 241`, then PARAMFMT2 + PARAMS with that parameter NULL and the others set, then
  `DONE(ERROR)` (LIVE, M5.4).
* A nested procedure's RETURNSTATUS and output parameters don't reach the client: `exec inner
  @y output` inside the called procedure gave its DONEINPROCs and a `DONEPROC(MORE|PROC)`, and
  only the outer procedure's RETURNSTATUS and PARAMFMT2/PARAMS came (LIVE, M5.4).
* FreeTDS only accepts a RETURNSTATUS as the procedure's status when the next token is a
  PARAM/PARAMFMT/DONE/DONEPROC (`freetds/src/tds/token.c:155`, `:701`); with ASE 16 the
  RETURNSTATUS observed was always the procedure's own status — but note that a *cancelled*
  RPC also emitted `RETURNSTATUS(0)` before `DONE(ATTN)` (LIVE L6).

### 3.4 Executing procedures from a language batch

`exec p …` inside LANGUAGE produces the same inner tokens, then `DONEPROC(MORE|PROC)` if more
statements follow, or `DONEPROC(PROC)` **as the final token** if the `exec` was the last
statement (LIVE L3, L4). Output parameters bound to batch variables come back as
`PARAMFMT2/PARAMS` with an empty name for positional arguments.

---

## 4. Dynamic SQL (`TDS_DYNAMIC` 0xE7 / `TDS_DYNAMIC2` 0x62)

### 4.1 Layout (FS p.205–213)

```
DYNAMIC : 0xE7 | Length:u16 | Type:u8 | Status:u8 | IdLen:u8 | id | StmtLen:u16 | stmt
DYNAMIC2: 0x62 | Length:u32 | Type:u8 | Status:u8 | IdLen:u8 | id | StmtLen:u32 | stmt
```

| Type | Value | Meaning |
|---|---|---|
| `TDS_DYN_PREPARE` | 0x01 | prepare `stmt` under `id` |
| `TDS_DYN_EXEC` | 0x02 | execute `id` (params follow if status HASARGS) |
| `TDS_DYN_DEALLOC` | 0x04 | drop `id` |
| `TDS_DYN_EXEC_IMMED` | 0x08 | prepare + execute `stmt` once |
| `TDS_DYN_PROCNAME` | 0x10 | unused ("Is this used?" in the spec) |
| `TDS_DYN_ACK` | 0x20 | server acknowledgement — ASE sends exactly `0x20`, not OR-ed with the request type (LIVE L5) |
| `TDS_DYN_DESCIN` / `DESCOUT` | 0x40 / 0x80 | describe input/output; **rejected by ASE 16** with error 3813 class 18 even when `TDS_PROTO_DYNAMIC` (47) is requested (LIVE L5) |

| Status | Value | Meaning |
|---|---|---|
| `TDS_DYNAMIC_HASARGS` | 0x01 | PARAMFMT + PARAMS follow |
| `TDS_DYNAMIC_SUPPRESS_FMT` | 0x02 | server may skip ROWFMT on re-execution (needs `TDS_RES_SUPPRESS_FMT` 62) |
| `TDS_DYNAMIC_BATCH_PARAMS` | 0x04 | several PARAMS rows follow (`TDS_REQ_DYN_BATCH` 98) |
| `TDS_DYNAMIC_SUPPRESS_PARAMFMT` | 0x08 | client omits PARAMFMT on re-execution (`TDS_REQ_DYNAMIC_SUPPRESS_PARAMFMT` 104); used by jConnect (CAP-jconnect: `e7 … 02 09 dyn100 0000 d7 …`) |

(status values: FS p.206; 0x04/0x08 from `go-dblib/tds/packageDynamic.go:41-44`.)

* `StmtLen` is present (as 0) for EXEC and DEALLOC per the spec (FS p.208) and as sent by
  FreeTDS/jConnect/jTDS (`freetds/src/tds/query.c:1735`, `:1915`; CAP-jconnect). go-dblib omits
  it for non-prepare types (`go-dblib/tds/packageDynamic.go:108`, `:169`); ASE accepted both
  (LIVE L5). Send it.
* The ACK from ASE carries no StmtLen field at all (`DYNAMIC type=0x20 status=0 id='s1'` and
  nothing else, LIVE L5). It is a DYNAMIC2 when the request was one. When the client asked for
  request capability 104, the ACK of a PREPARE and of an EXEC has status `0x08`
  (SUPPRESS_PARAMFMT); a DEALLOC's has 0 (LIVE, 16.0 and 15.7, M9.1; jConnect's `dml` capture
  shows the same).
* **SUPPRESS_PARAMFMT (status 0x08, capability 104)** leaves the PARAMFMT out of an EXEC: the
  server reads the PARAMS by the last format sent **for that statement**, not the last one on
  the connection (LIVE, M9.1: statement A executed with its format, then B with another, then
  A suppressed, inserted A's values right; a language request in between changes nothing).
  An EXEC suppressed before any execution of the statement sent a format is refused cleanly:
  error 201 "expects parameter … Invalid pointer param number 4", RETURNSTATUS -6, then 1622
  "Type '4' not implemented" and DONE(ERROR), the connection fine. The driver suppresses only
  when the statement's previous execution sent exactly the same format bytes and was read to
  its end without an error or a cancel (D48). Both servers grant 104.

### 4.2 Lifecycle as observed (LIVE L5)

| Step | Client sends | ASE answers |
|---|---|---|
| prepare | `DYNAMIC(PREPARE, id, "create proc s1 as select name, dbid from master..sysdatabases where dbid = ?")` | `DYNAMIC(ACK)` `PARAMFMT2`(one unnamed `smallint`, typed from the column!) `ROWFMT2` `DONE(FINAL)` |
| execute | `DYNAMIC(EXEC, HASARGS, id)` `PARAMFMT` `PARAMS` | `DYNAMIC(ACK)` `ROWFMT2` `ROW…` `DONEINPROC(MORE\|COUNT\|0x40)` `DONEPROC(PROC)` ← final token is DONEPROC |
| execute, no params | `DYNAMIC(EXEC, 0, id)` | same shape |
| deallocate | `DYNAMIC(DEALLOC, id)` | `DYNAMIC(ACK)` `DONE(FINAL)` |
| exec-immediate | `DYNAMIC(EXEC_IMMED, id='', stmt)` (no `create proc` prefix needed) | `DYNAMIC(ACK)`, then the statement's messages and `DONE`; `SELECT` is refused (7345); an INSERT was executed (it reached the NOT NULL check, 233) |

Failure shapes: a failed prepare returns `ACK`, `EED`, `DONE(ERROR)` and leaves **no**
statement behind (later EXEC → 590 "Prepared statement 's2' does not exist"). A multi-statement
prepare returns only the first ROWFMT at prepare time; execution returns all result sets.

### 4.3 Server-side rules discovered LIVE (L5)

* **Always prefix `create proc <id> as `.** ASE implements prepared statements as temporary
  procedures. A PREPARE without the prefix is *executed immediately* (returns ROWFMT/ROW/DONE)
  and nothing is prepared; with a `?` in it the task died with SIGSEGV in
  `rvm_process_execproc` (server error log, the session was disconnected). Requesting
  `TDS_PROTO_DYNPROC` (48) did not change this. The spec says the *client library* adds the
  prefix when DYNPROC is on (FS p.207); every reference client always adds it:
  `go-ase/dynamic.go:68`, `thda/stmt.go:53`, `freetds/src/tds/query.c:1294` (when the capability
  is granted), jConnect and jTDS (CAP-jconnect, CAP-jtds).
* `?` placeholders are only allowed where the type can be inferred: WHERE clauses, `SET` of an
  UPDATE, `VALUES` of an INSERT. `select ? as a` fails at prepare with 7332 (FreeTDS emulates
  prepares on the similar error 2782, `freetds/src/tds/token.c:2493`; jConnect falls back to a
  parameterized language command, CAP-jconnect).
* Parameters of `DYN_EXEC` **must be unnamed** — a named `@x` gave error 201 "expects
  parameter … not supplied" (the spec says names are not supported, FS p.208).
* EXEC parameters are converted as a procedure call's **positional** ones (LIVE, M9.1, 16.0 and
  15.7): into a `numeric(10,2)` parameter DECN(10,2), (2,1), (12,4), (38,2), (38,4) and (5,0),
  a float and an int all stored right, in a statement that inserts and reads back by
  `@@identity` (the shape that broke named RPC numerics on 16.0, §3.2); a varchar for a number
  is 257. A **BLOB** parameter needs the LOB usertype (19/20/36) as in a call: with usertype 0,
  16.0 answers 3805 "token datastream length was not correct"; with them, 30 000-character text,
  70 000-byte image and 80 000-byte unitext values went in on both servers.
* Prepared statements are **not transactional**: one prepared inside `begin tran` survives the
  `rollback`, and a DEALLOC inside one isn't undone by it (LIVE, M9.1). A statement runs in the
  database it was prepared in (prepared after `use master`, it read `master..sysdatabases`
  after `use` back). DEALLOC of an id the server doesn't have is error 590, `DONE(ERROR)`.
* Statement ids: up to 255 bytes accepted (200 tested, with `TDS_REQ_LARGEIDENT` 83 granted;
  the spec says 30 is "widely supported", FS p.206). Reusing a live id fails with 2010 "A
  procedure by that name already exists"; reusing after DEALLOC is fine. Ids are per
  connection; keep a per-connection counter (go-ase uses a `stmt%d` name pool,
  `go-ase/dynamic.go:60`).
* The server's prepare-time PARAMFMT gives the exact parameter types; go-ase and thda re-send it
  verbatim and coerce the user's values into it (`go-ase/dynamic.go:264-303`).
* Temp tables: the prepare resolves objects at prepare time (`#nope` not found → 208), so the
  temp table must exist before preparing.
* Prepared statements die with the connection; DEALLOC them when the user closes the statement
  (and on pool release), otherwise they accumulate as temporary procedures.

### 4.4 Describe protocol

With `TDS_PROTO_DYNAMIC` off (and, on ASE 16, regardless of it) the formats come back at
PREPARE time (FS p.209). DESCIN/DESCOUT requests fail (LIVE L5). So input/output metadata
for prepared statements is only available from the PREPARE response.

### 4.5 Batched executions

`DYNAMIC(EXEC, status 0x05)` + one PARAMFMT + N PARAMS executes N times (LIVE L13). The
response shape was irregular (first iteration `DONEINPROC`+`DONEPROC(MORE)`, later ones plain
`DONE`), so count rows from every COUNT-flagged DONE-family token.

### 4.6 What the reference implementations do, and the recommendation

| Client | Plain SQL | SQL with parameters | Stored procedures |
|---|---|---|---|
| go-ase | LANGUAGE (`go-ase/language.go`) | prepares a DYNAMIC2 `create proc stmtN as …` for **every** parameterized call, then EXEC (`go-ase/genericExec.go:38-58`); `Query*` additionally wraps it in a cursor (`go-ase/conn.go:143-161`) | via SQL |
| thda/tds | LANGUAGE (`thda/session.go:463`) | DYNAMIC2 `create proc gtdsN as …` + EXEC + DEALLOC (`thda/stmt.go:51-53`) | via SQL |
| AdoNetCore | LANGUAGE | LANGUAGE status 1 + PARAMFMT2 + PARAMS, `?` → `@pN` (`adonet/Internal/InternalConnection.cs:620-698`) | DBRPC (`adonet/Token/DbRpcToken.cs`) |
| jConnect | LANGUAGE | default (`DYNAMIC_PREPARE=false`): LANGUAGE + params with `@p0…`; with prepare enabled: DYNAMIC `create proc dyn100 as …`, EXEC with `SUPPRESS_PARAMFMT` on repeats, fallback to language when prepare fails (CAP-jconnect) | DBRPC, positional |
| jTDS | LANGUAGE | DYNAMIC `create proc jtds000001 as …`, LANGUAGE + `@P0` params as fallback (CAP-jtds) | DBRPC |
| FreeTDS | LANGUAGE | LANGUAGE + params (`?` → `@P1…`); DYNAMIC on explicit prepare (`freetds/src/tds/query.c:347-385`, `:1192-1310`) | DBRPC |

Why the SQL-Server style (`sp_executesql`) is not an option: the procedure does not exist on
ASE 16 (`DBRPC sp_executesql` → 2812, LIVE L3; not in `sybsystemprocs`).

**Recommendation.**

1. `query(sql, params)` → LANGUAGE + PARAMFMT2 + PARAMS. Rewrite `?` (and optionally `:name`)
   to `@pN`, send only referenced parameters, choose types client-side. One round trip, no
   server objects, parameters allowed in select lists, works in multi-statement batches and
   around `exec`. Plan reuse comes from ASE's statement cache, not from the protocol.
2. `prepare(sql)` (explicit, opt-in) → DYNAMIC2 PREPARE with `create proc <id> as` prefix, use
   the returned PARAMFMT2 for typing, EXEC with unnamed parameters, DEALLOC on close. Document
   the `?`-placement restriction; fall back to (1) on error 7332, like jConnect.
   *As built (M9.1, D48):* the driver encodes the values by inference (as jConnect does), except
   that an untyped string for a placeholder the PARAMFMT2 says is numeric is sent as that type
   (ASE won't convert a string to a number, 257); it exposes the PARAMFMT2 as `ps.parameters`.
   A prepare refused with 7332 falls back to (1), as jConnect's does (LIVE capture: DYNAMIC
   prepare, `EED 7332`, then `LANGUAGE` with PARAMFMT/PARAMS); `ps.precompiled` says which.
3. `callProcedure(name, params)` → DBRPC (DBRPC2 only for names > 255 bytes) with named or
   positional parameters, returning rows, return status and output parameters (M5.4, D39).
4. Array inserts → LANGUAGE with status `0x05` (batch params) when capability 99 is granted.

---

## 5. Result processing

### 5.1 Row formats

**ROWFMT (0xEE)** — FS p.305:
```
Length:u16 | NumCols:u16 | per column:
  NameLen:u8 name | Status:u8 | UserType:i32 | DataType:u8 | type-info | LocaleLen:u8 locale
```
**ROWFMT2 (0x61)** — FS p.309:
```
Length:u32 | NumCols:u16 | per column:
  LabelLen:u8 label | CatalogLen:u8 catalog | SchemaLen:u8 schema | TableLen:u8 table |
  ColumnLen:u8 column | Status:u32 | UserType:i32 | DataType:u8 | type-info | LocaleLen:u8 locale
```
* type-info depends on DataType (length byte / 4-byte length / precision+scale / text object
  name / BLOB class id) — see the datatypes document. TDS_BLOB additionally has a 2-byte
  ClassIDLen + ClassID (FS p.307).
* Column status bits (same values in both, FS p.306/311): `0x01 HIDDEN`, `0x02 KEY`,
  `0x04 VERSION`, `0x08 COLUMNSTATUS` (a status byte precedes each value in ROW), `0x10
  UPDATABLE`, `0x20 NULLALLOWED`, `0x40 IDENTITY`, `0x80 PADCHAR`. ASE 16 sets `0x10` on
  ordinary result columns (LIVE L1) — it is not a reliable updatability hint.
* ROWFMT2 naming (LIVE L14): `label` is the alias (empty if none); `column` is the underlying
  column (or the alias for an aliased expression; empty for an unnamed expression); catalog,
  schema and table are filled for real columns. Display name = label if non-empty, else
  column (`adonet/Internal/FormatItem.cs` `DisplayColumnName`). ROWFMT's single name is the
  alias or the column name (FS p.312).
* Which one ASE sends: ROWFMT2 if `TDS_WIDETABLE` (59) was requested and granted; ROWFMT when
  it was not, when response bit `TDS_NOWIDETABLES` (45) is set, or when `TDS_RES_NOXNLDATA`
  (61) is set (LIVE L8). ROWFMT is smaller (no catalog/schema/table) — worth using if the
  driver does not expose that metadata, but it limits results to 255-byte names and the narrow
  PARAMFMT (2-byte length) for parameters coming back.
* `TDS_DATA_COLUMNSTATUS` (58) was refused by ASE 16 (LIVE L8), so the per-value status byte
  will not appear; still honour the format status bit `0x08` if present.

### 5.2 ROW (0xD1)

`0xD1` followed by each column's value encoded per the current row format (FS p.303): fixed
types without a length, variable/nullable types with a 1- or 4-byte length (0 = NULL for most
types), text/image with a text-pointer prefix. Hidden columns (status `0x01`) are present in
the data and must be removed before handing the row to the application (browse mode, cursors —
LIVE L9: `id` and the `timestamp` column arrive as hidden key columns in `select v … for
browse`).

### 5.3 Other result tokens

| Token | Layout | When / notes |
|---|---|---|
| CONTROL 0xAE | `Length:u16`, per column `FmtLen:u8 fmt` (FS p.113) | after every ROWFMT(2) unless response cap `TDS_RES_NO_TDSCONTROL` (67) — LIVE L8 (`len=2 0000` for 2 columns). Holds user `controlrow` formats; ignore. go-dblib and thda request 67 (`go-dblib/tds/conn.go:363`, `thda/messages.go:405`) |
| ORDERBY 0xA9 | `NumCols:u16` then `NumCols × u8` column numbers (FS p.281). The count doubles as the length prefix of the class rule | after ROWFMT for any `order by` (LIVE L9), also with WIDETABLE |
| ORDERBY2 0x22 | `Length:u32 NumCols:u16 NumCols × u16` (FS p.283) | >255 columns; not observed |
| ALTNAME 0xA7 | `Length:u16 Id:u16`, per operator `NameLen:u8 name` | before ALTFMT (FS p.85); LIVE L9. ASE 16 sends every name empty (`a7 0400 0200 00 00` for two operators; fixtures `isql/compute`, `jconnect/browse-compute`) |
| ALTFMT 0xA8 | `Length:u16 Id:u16 NumOps:u8`, per op `OpType:u8 OpCol:u8 UserType:i32 DataType:u8 type-info LocaleLen:u8 locale`, then `NumBy:u8` + `NumBy × u8` by-columns (FS p.77). No per-op status, so no column-status byte in ALTROW. Layout confirmed byte for byte LIVE (narrow and wide sessions): `compute count(dbid) by dbid` → `0100 01 4b 02 06000000 38 00 01 02` | COMPUTE clauses; operator codes `0x4B count, 0x4D sum, 0x4F avg, 0x51 min, 0x52 max`; `OpCol` and the by-columns are 1-based row-format columns; the usertype is the operand's (6 for a smallint `count`). All ALTNAMEs and ALTFMTs come after the ROWFMT and before ORDERBY and the first ROW; the ids need not follow the clause order (the `by` clause was id 1 although written second). ALTFMT2/ALTROW2 are spec placeholders only (FS p.83). Also LIVE (16.0 SP03 and 15.7 ESD#1): operator `0x61` is `count_big` (not in FS; BIGINT, usertype the operand's), `sum`/`avg` come as the widened type with the operand's usertype (`sum` of a smallint: INTN(4), usertype 6), and **the length is wrong for a 4-byte type length**: ASE counts every operator's length field as one byte, so `compute max(u)` over a unichar(5) (LONGBINARY, `u32` length 10) declares 13 bytes for 16 (`a8 0d00 0100 01 52 02 22000000 e1 0a000000 00 00`). Parse the body by its content and skip only what a longer length leaves. Unichar/univarchar are the only operands that hit it: a compute value can't be wider than 255 bytes (error on `max` of a varchar(300)) |
| ALTROW 0xD3 | `Id:u16` + values per ALTFMT[Id] | interleaved with ROWs: each right after the rows of the group it sums up, a `compute` without `by` after the last row; the DONE count *includes* compute rows (LIVE L9: 3 rows + 2 compute rows → count 5). A `compute` over no rows still sends one ALTROW, of NULLs (LIVE, `by` or not) |
| TABNAME 0xA4 | `Length:u16` + repeated `NameLen:u8 name` | browse mode only; ASE appended an empty name (LIVE L9, again in fixture `isql/browse`) — parse until the length is consumed |
| COLINFO 0xA5 | `Length:u16`, per column `ColNum:u8 TabNum:u8 Status:u8 [NameLen:u8 name if Status&0x20]` (FS p.105); statuses `0x04 EXPR, 0x08 KEY, 0x10 HIDDEN, 0x20 RENAME` | browse mode only. LIVE (`select v, v as alias, id+1 from #b for browse`): `v` 0x00; `alias` 0x21 + base name `v` (bit 0x01 is undocumented); the expression 0x04 with table 0; the hidden key `id` 0x18 and `timestamp` 0x10. ROWFMT marks those two HIDDEN (0x01) too, and the plain columns `v`/`alias` get status 0x34 (0x04 VERSION set, unexplained). ASE 15.7 differs (LIVE, `select v from #b for browse`): it adds only the hidden `timestamp`, not the primary key, and marks `v` itself KEY (0x08) in COLINFO. So the hidden columns are the server's choice: drop whatever is HIDDEN |
| KEY 0xCA | values per the current ROWFMT, no length (FS p.231) | cursor update/delete |
| RETURNSTATUS 0x79 | `i32` | procedures (§3.3) |
| PARAMFMT(2)/PARAMS | as in §3 | output params, EED extra data |
| RETURNVALUE 0xAC | `Length:u16 NameLen:u8 name Status:u8 UserType:i32 DataType:u8 type-info DataLen data` (FS p.299) | output params on non-wide sessions (LIVE L8); status `0x02 TDS_FUNC_RET` = non-integer return value |

### 5.4 Result-set boundaries

* A result set starts at ROWFMT(2) and ends at the next DONE/DONEINPROC (or DONEPROC); its
  DONE carries the row count (`DONE_COUNT`). A ROWFMT with zero following rows is an empty
  result set (`select … where 1=0` → `ROWFMT2 DONE(COUNT,0)`, LIVE L1).
* Statements without results yield only a DONE-family token. Expose them as "no result set"
  with an optional count, not as empty result sets.
* Messages (EED), ENVCHANGE, RETURNSTATUS and output parameters arrive between result sets and
  belong to the request/procedure, not to a result set.

### 5.5 DONE / DONEPROC / DONEINPROC

`0xFD|0xFE|0xFF  Status:u16  TranState:u16  Count:i32` (fixed 8 bytes; FS p.197–203).

| Bit | Name | Meaning / observed |
|---|---|---|
| 0x0000 | DONE_FINAL | no bits: last DONE of the request |
| 0x0001 | DONE_MORE | more results follow in this response |
| 0x0002 | DONE_ERROR | the statement failed (an EED with class > 10 normally precedes it) |
| 0x0004 | DONE_INXACT | a transaction is open after this statement (`begin tran`, chained mode — LIVE L2, L15) |
| 0x0008 | DONE_PROC | set on DONEPROC (observed `0x0008`/`0x0009`) |
| 0x0010 | DONE_COUNT | Count is valid |
| 0x0020 | DONE_ATTN | acknowledges an attention (§8) |
| 0x0040 | DONE_EVENT (spec) | **always set on DONEINPROC by ASE 16**; not an event marker there (§3.3) |
| 0x0080 | DONE_CUMULATIVE | go-dblib name (`go-dblib/tds/packageDone.go:26`), tied to response cap 71; granted by ASE 16 but no visible effect (LIVE L16) |

**Count.** Only meaningful with `DONE_COUNT`. Without it the field may hold a stale value from
an earlier statement (LIVE L7: `OPTIONCMD` acks with `count=3`; L1: `nocount` DONE with
`count=1`; L3: final RPC DONE echoing the last statement). Counts appear for DML, for `select`
(rows returned, including compute rows), and for variable assignment selects.

**Triggers and procedures (LIVE 2026-12-08, 16.0 and 15.7).** A trigger's statements arrive as
DONEINPROC inside the statement that fired it, before its DONE: `insert` into a table whose
insert trigger updates 3 rows gives `DONEINPROC(0x55, count 3)` then `DONE(0x10, count 1)`. In
a procedure or a prepared statement (DYNAMIC EXEC), the trigger's DONEINPROCs come before the
firing statement's own DONEINPROC, and the procedure ends with `DONEPROC` (an RPC with a final
`DONE`) without COUNT. Outside a user transaction a trigger's DONEINPROC carries INXACT and
TranState 1, a procedure's own statements TranState 2; inside `begin tran` they look the same.
jConnect reports every count by default (`[3, 1]`), only the DONE ones with
`IGNORE_DONE_IN_PROC=true` (`[1]`), and the last count of a procedure from `executeUpdate()`.
The driver's `statementCounts` follows the last two (D40).

**TranState.** The spec's table (FS p.198) says 1 = TRAN_SUCCEED, 2 = TRAN_PROGRESS,
3 = STMT_ABORT, 4 = TRAN_ABORT; AdoNetCore copies it (`adonet/Enum/TranState.cs:14-26`). ASE 16
actually sends (LIVE L2, verified against `@@transtate`):

| DONE TranState | Situation | `@@transtate` |
|---|---|---|
| 1 | transaction in progress | 0 |
| 2 | no transaction / last one committed (also after login) | 1 |
| 3 | transaction aborted and rolled back (also after an explicit `rollback`) | 3 |
| 4 | statement aborted, transaction continues (e.g. duplicate key inside `begin tran`) | 2 |

go-dblib's names match this (`go-dblib/tds/packageDone.go:36-40`: IN_PROGRESS=1, COMPLETED=2,
FAIL=3, STMT_FAIL=4); thda's (`thda/messages.go:523-526`) and AdoNetCore's do not. AdoNetCore
rolls back the transaction when it sees "TDS_TRAN_ABORT" = 4
(`adonet/Internal/InternalConnection.cs:376`, `:420`), i.e. on a *statement* abort — a bug. The
DONE that delimits EED extra data carried TranState 0 (LIVE L1). Recommendation: use
`DONE_INXACT` for "is a transaction open", treat TranState as diagnostic only.

### 5.6 Detecting the end of a request

Algorithm (works for every LIVE shape):

1. Parse tokens incrementally until the packet with `EOM` has been fully consumed.
2. The last token must be DONE or DONEPROC (DONEINPROC is always followed by more tokens,
   FS p.203) without `DONE_MORE`; otherwise report a protocol error. Observed final tokens:
   `DONE` for language batches and RPCs, `DONEPROC` for dynamic EXEC and for batches whose last
   statement is an `exec` (LIVE L3, L4, L5).
3. Do not stop at the first "DONE without MORE" before EOM: nothing in the observed streams
   put one before the end, but EOM is the authoritative boundary (FS p.8). go-dblib, in the
   other direction, invents a `DONE_FINAL` when EOM arrives without one
   (`go-dblib/tds/channel.go:628`).
4. The DONE with `DONE_ATTN` is a special final token (§8).

### 5.7 Errors interleaved with results (LIVE L1, L2, L9)

| Kind | Stream | Batch continues? |
|---|---|---|
| Compile-time error (syntax, missing object) | `EED(class 15/16)` `DONE(ERROR)` — no other statement of the batch ran | no |
| Runtime error that aborts the batch (divide by zero 3607, conversion 249) | earlier results intact; the failing select may already have sent its ROWFMT: `ROWFMT2 EED DONE(ERROR)` final; transaction rolled back (TranState 3) | no |
| `raiserror` | `EED(class 16)` `DONE(MORE\|ERROR)` | yes |
| Constraint violation (2601 dup key, 233 not-null) | `EED(status 0x01)` `PARAMFMT` `PARAMS` (extended error data) `DONE(MORE)`, then `EED 3621 "Command has been aborted." (class 10)` `DONE(MORE\|ERROR\|COUNT, 0)` | yes (statement aborted) |
| Error inside a procedure | `EED` `DONEINPROC(MORE\|ERROR\|0x40)` | procedure continues unless the error aborts the batch |

Driver policy suggestion: keep a per-request list of messages; attach every EED to the
statement whose DONE follows it; fail the request (or the statement, in a multi-result API)
when an EED with class > 10 or a `DONE_ERROR` was seen; still drain the response to EOM before
reporting, so the connection stays usable. go-ase only fails on `DONE_ERROR`
(`go-ase/helper.go:14-34`) and aggregates EEDs into the error (`go-dblib/tds/channel.go:389-438`).

---

## 6. Messages

### 6.1 EED (0xE5) — FS p.215

```
Length:u16 | MsgNumber:u32 | State:u8 | Class:u8 | SQLStateLen:u8 SQLState |
Status:u8 | TranState:u16 | MsgLen:u16 msg | ServerLen:u8 server | ProcLen:u8 proc | Line:u16
```
* `Status`: `0x00 TDS_NO_EED`; `0x01 TDS_EED_FOLLOWS` — extended error data follows as
  PARAMFMT + PARAMS(+…) and is terminated by a `DONE(MORE)` (FS p.217–219); `0x02 TDS_EED_INFO`
  — library-private (cluster redirect), must not be shown to the application (FS p.216–219;
  go-dblib drops it, `go-dblib/tds/channel.go:258`). LIVE: status 1 for 2601 (index, database,
  owner, table, column) and 233 (database, owner, table, column); always narrow PARAMFMT
  (L1, L5). Never observed status 2. The DONE(MORE) comes straight after the PARAMS even
  inside a procedure with output parameters (`raiserror ... with errordata`, and 2601, as its
  last statement or before `return`; LIVE Dec 2026, 16.0 and 15.7): the procedure's
  DONEINPROC, RETURNSTATUS and output PARAMFMT2/PARAMS follow it.
* The PARAMFMT/PARAMS after an `EED_FOLLOWS` are **not** output parameters. FreeTDS consumes them
  right after the EED (`freetds/src/tds/token.c:2390` onward). AdoNetCore does not special-case
  them (`adonet/Internal/Handler/ResponseParameterTokenHandler.cs`), and go-ase's result loop
  would hit "unhandled package type" for them — avoid both mistakes: after an EED with status
  bit 0x01, attach following PARAMFMT/PARAMS to that message until the next DONE.
* `TranState` in EED is the raw `@@transtate` (0 in progress, 1 committed/none, 2 statement
  aborted, 3 transaction aborted) — a *different* encoding from DONE's (LIVE L2).
* `SQLState`: 5 ASCII bytes, e.g. `42000`, `23000`, `22012`; `ZZZZZ` means "none" (FreeTDS maps
  it to null, `freetds/src/tds/token.c` near `:2380`); empty for `print` and `raiserror`.
* Message text often ends in `\n`; trim one trailing newline (`go-dblib/tds/packageEED.go:98`).
* `Line` is 1-based within the batch or procedure; `0` = not applicable; 65535 was observed
  (LIVE L5, error 590) — treat as unknown.
* `ServerLen/server`: server name (`DB_TEST`); `proc`: procedure name or empty (temporary
  procedure names like `s3` for prepared statements, LIVE L5).

### 6.2 ERROR (0xAA) / INFO (0xAB) — FS p.225, p.229

Identical layout without SQLState/Status/TranState: `Length:u16 MsgNumber:u32 State:u8 Class:u8
MsgLen:u16 msg ServerLen:u8 server ProcLen:u8 proc Line:u16`. ASE 15/16 sends them only when
the client sets `TDS_RES_NOEED` (2) — LIVE L8: `INFO 5701 class 0`, `ERROR 208 class 16`
(informational messages lose their class 10 and become class 0). jTDS sets NOEED (its capture
shows `0xAA` for a missing table, CAP-jtds). Parse them; do not request NOEED.

### 6.3 Severity classification

* ASE classes observed: 10 for informational messages (`print`, 5701/5703/5704
  environment changes, 2528 DBCC, 3621 "Command has been aborted"); 11–16 for user errors
  (102/156 syntax = 15, 208 = 16, raiserror = 16 regardless of the number, 2601 = 16); 18 for
  internal/protocol errors (3807 bad OPTIONCMD, 3813 bad dynamic token, 1622 unknown packet
  type).
* Rule used by the reference clients: **class ≤ 10 → informational, > 10 → error**
  (`adonet/Internal/Handler/MessageTokenHandler.cs:36`, `freetds/src/tds/token.c:2369`; jConnect
  surfaces ≤ 10 as `SQLWarning` and > 10 as `SQLException` — from jConnect documentation, not
  re-verified here). Adopt the same rule, but decide *request failure* by "any error-class
  message or DONE_ERROR" (3621 is class 10 yet always accompanies a failed statement).
* `print 'x'` → `EED msg=0 state=1 class=10 sqlstate='' line=N`, followed by its own DONE
  (LIVE L1). `print 'after %1!', 'x'` is formatted server-side.
* `raiserror N 'text'` → `EED msg=N class=16 sqlstate=''` + `DONE(MORE|ERROR)` and the batch
  continues (LIVE L1).
* Severity ≥ 19 conventionally terminates the connection — **VERIFY LIVE** (see §12).

### 6.4 Delivery timing

Messages are buffered with the rest of the output: a `print` before a `waitfor` was delivered
only at the end of the batch (LIVE L11). Applications cannot use `print` for progress
reporting over TDS unless the packet fills.

---

## 7. ENVCHANGE and OPTIONCMD

### 7.1 ENVCHANGE (0xE3) — FS p.223

`Length:u16`, then repeated `Type:u8 NewLen:u8 new OldLen:u8 old` until the length is used up.

| Type | Meaning | Observed |
|---|---|---|
| 1 | database | login (`master`), `use tempdb` → `(1,'tempdb','master')` + EED 5701 (class 10) |
| 2 | language | login, `set language us_english` → EED 5703 |
| 3 | character set | login (`iso_1`) + EED 5704 |
| 4 | packet size | login (`'2048'`, old value empty) — new packet size applies to subsequent packets |

* Parse generically; ignore unknown types (each entry is self-delimiting). Values are strings in
  the connection charset (packet size is decimal text).
* No ENVCHANGE is emitted for `set textsize`, `set rowcount`, `set chained`, `set transaction
  isolation level`, `set quoted_identifier`, nor for the equivalent OPTIONCMDs (LIVE L7). A driver
  cannot learn session option changes made by user SQL from the token stream; it must re-query
  (`select @@textsize, @@isolation, @@tranchained, @@options`) if it needs to know.
* Changing the database through a parameter works: jConnect sends `use @p0` with a varchar
  parameter (CAP-jconnect).

### 7.2 OPTIONCMD (0xA6) — FS p.273–279

```
0xA6 | Length:u16 | Command:u8 | Option:u8 | ArgLen:u8 | arg
```
Commands: `1 SET`, `2 DEFAULT`, `3 LIST` (client asks), `4 INFO` (server answers a LIST).

Options (spec numbering — **verified** for the ones marked ✓):

| # | Option | Arg | | # | Option | Arg |
|---|---|---|---|---|---|---|
| 1 | DATEFIRST | 1 byte | | 24 | FORMATONLY | bool |
| 2 | TEXTSIZE ✓ | int32 | | 25 | CHAINXACTS ✓ | bool |
| 3 | STAT_TIME ✓ | bool | | 26 | CURCLOSEONXACT | bool |
| 4 | STAT_IO | bool | | 27 | FIPSFLAG | bool |
| 5 | ROWCOUNT ✓ | int32 | | 28 | RESTREES | bool |
| 6 | NATLANG | string | | 29 | IDENTITYON | table name |
| 7 | DATEFORMAT | 1 byte (1 mdy … 6 dym) | | 30/31 | CURREAD / CURWRITE | string |
| 8 | ISOLATION ✓ | 1 byte 0–3 | | 32 | IDENTITYOFF | table name |
| 9 | AUTHON | string | | 33 | AUTHOFF | string |
| 10 | CHARSET | string | | 34 | ANSINULL | bool |
| 13 | SHOWPLAN | bool | | 35 | QUOTED_IDENT ✓ | bool |
| 14 | NOEXEC | bool | | 36 | ANSIPERM | bool |
| 15 | ARITHIGNOREON | int32 flags | | 37 | STR_RTRUNC | bool |
| 17 | ARITHABORTON | int32 flags | | 38 | SORTMERGE | bool |
| 18 | PARSEONLY | bool | | 39 | JTC | bool |
| 20 | GETDATA | bool | | 40–42 | CLIENTREALNAME / HOSTNAME / APPLNAME | string |
| 21 | NOCOUNT ✓ (LIST) | bool | | 43/44 | IDENTITYUPD_ON/OFF | table name |
| 23 | FORCEPLAN | bool | | 45–48 | NODATA, CIPHERTEXT, SHOW_FI, HIDE_VCC | bool |

* go-dblib numbers the options sequentially and is wrong from 11 upward (`go-dblib/tds/
  packageOptionCmd.go:42-81`, e.g. its CHAINXACTS = 23). LIVE L7: `SET 25 = 1` made
  `@@tranchained` = 1. FreeTDS (`freetds/include/freetds/proto.h` option enum) and AdoNetCore
  (`adonet/Token/OptionCommandToken.cs:107-329`) agree with the spec up to 35; FreeTDS's 36–38
  (ARITHIGNOREOFF…) differ from the spec — use the spec table.
* Integer arguments are in the client's byte order (LIVE L7), not XDR as FS p.276 claims;
  AdoNetCore's little-endian `BitConverter.GetBytes` (`adonet/Token/OptionCommandToken.cs:57`)
  works because it logs in little-endian.
* Responses: SET → `DONE(FINAL)`; LIST → `OPTIONCMD(cmd=4 INFO, option, arg)` + `DONE`; an
  unknown option or the DEFAULT command → `EED 3807 class 18` + `DONE(ERROR)` (LIVE L7 — DEFAULT
  is not implemented by ASE 16).
* When to use OPTIONCMD instead of SQL: cheap, parse-free session tweaks that can be prepended to
  the next request in the same message (LIVE L7: OPTIONCMD + LANGUAGE in one request), e.g.
  textsize / rowcount / isolation before a query; and a parse-free ping (AdoNetCore pings with
  `LIST STAT_TIME`, `adonet/Internal/InternalConnection.cs:266`). Plain SQL `set …` is equivalent
  and more readable; prefer it in the post-login batch.
* **`LIST` is the driver's `ping()`** (M6.2): `A6 03 00 03 03 00` (`LIST STAT_TIME`) is answered
  with `OPTIONCMD(INFO, 3, 00)` + `DONE(FINAL)` in well under a millisecond. LIVE L18, 16.0 and
  15.7, for options 1-5, 7, 8, 13, 14, 18, 21, 25 and 35: the server answers under `set noexec
  on` and `set parseonly on` (where a `select` or a `print` returns a bare `DONE`), begins no
  transaction in chained mode, and leaves an open transaction as it is (the `DONE` keeps
  `INXACT`). A SQL ping can promise none of that: on 15.7 `select @@trancount` itself begins a
  transaction in chained mode.

---

## 8. Cancel / attention

### 8.1 Protocol

* Client: a header-only packet (length 8) of type `TDS_BUF_ATTN` (6) with status
  `TDS_BUFSTAT_ATTN|EOM` (0x05) (FS p.21–22; `adonet/Packet/AttentionPacket.cs:11`). jConnect sends
  status `0x01` only (CAP-jconnect); ASE 16 accepted both (LIVE L6). It is sent in-band, while
  the response is still being read.
* Spec: the server stops, discards the rest of the request, and answers with a packet of type
  NORMAL carrying status `ATTNACK` (0x02) + EOM; the client discards everything until then
  (FS p.22). The spec also notes that older servers instead acknowledge with a
  `DONE(DONE_ATTN)` at the end of a message.
* **ASE 16 does the latter** (LIVE L6): the acknowledgement is an ordinary `RESPONSE` message
  (type 4, status `0x01`, no ATTNACK bit) whose last token is `DONE` with status `0x0020`
  (count = rows already produced for the current statement, e.g. 881). The stream before it is
  cut on a **token boundary** (complete ROW, then DONE(ATTN)) in all three trials, so it can be
  parsed normally. For an RPC, the stream contained the partial procedure output,
  `RETURNSTATUS(0)`, `DONEINPROC` and then `DONE(ATTN)`.
* Latency: the ack for a `waitfor` arrived within ~10 ms; while streaming a large result ASE
  first flushed the packet it was building (plus at most one more) before the ack.
* ASE 15.7 acknowledges the same way (LIVE L18): `DONE(ATTN)`, never ATTNACK, token-aligned.
  In several thousand cancels of large results on each server, with rows spanning packets,
  the cut stream parsed, **except while the server converts a `text` value** (LIVE L18, found
  by the M6.2 review, both servers): with a client charset other than the server's, a cancel
  that lands in a `text` value spanning packets leaves the rest of the message unparseable in
  most cases (36 of 40 with 30 KB values, 15 of 60 with 3 KB, none at 1 KB or less). The value
  in flight is zero-filled to its declared length and what follows is out of place. `image`,
  `unitext` and unconverted `text` were fine. **The message still ends with `DONE(ATTN)`, its
  last 9 bytes**, 100 of 100: so a driver dropping a cancelled response must fall back to the
  spec's tail check rather than fail (§8.2 step 3).
* The `DONE(ATTN)` carries the transaction state: `0x24` (`INXACT|ATTN`) inside a transaction,
  `0x20` outside, and so do the `DONE`s after it (LIVE L18). **Stopping a statement that
  changes data can roll the whole transaction back** (LIVE L18, found by the M6.2 review, both
  servers): an `update`, `delete` or `insert … select` inside `begin tran` cancelled mid-way
  was acknowledged with `DONE(ATTN)` status `0x20`, TranState 3 (aborted), `@@trancount` 0,
  and the rows the transaction had written before it were gone. No EED says so. Sometimes
  only the statement is undone instead (status `0x34`, TranState 4: the transaction goes on).
  Cancelling a `waitfor` or a `select` left the transaction open every time.
* The attention's status byte makes no difference: `0x05`, `0x01` and `0x04` were handled alike
  on both servers, §8.4's behaviour included (LIVE L18).

### 8.2 Driver algorithm

As implemented (`src/session/session.ts` and `src/session/cancel.ts`, M6.2):

1. On cancel (user request, timeout, aborted signal, iterator abandoned): if the request's
   response is still being read and no attention is pending, send the attention packet. A
   request still queued is just never sent. **Never send an attention when nothing is in
   flight**: it is acknowledged all the same (§8.3), which would have to be read.
2. Keep reading and **parsing** tokens but discard rows/messages (you still need format state
   and EOM tracking; an `ENVCHANGE` still applies, as the request did run that far). Each time
   an EOM-terminated message ends, check whether it held a DONE-family token with `DONE_ATTN`:
   * yes → the attention is acknowledged: go to step 4;
   * no → this was the (already complete) response of the request; keep reading — **one more
     message containing the DONE(ATTN) will follow**.
3. A message being dropped that **doesn't parse** (§8.1: a converted `text` value cut short):
   stop parsing it, and when it ends look at its last 9 bytes, the spec's tail check. A
   DONE-family token with `DONE_ATTN` there is the acknowledgement (the driver takes the
   transaction state from it); then reset the parser, whose errors are otherwise sticky, and
   go on to step 4. Without it, the parse error stands (`EPROTOCOL`). Only the dropped
   response gets this leeway: the probes' answers must parse. Defensively, for other
   servers/versions: a packet header with `ATTNACK` (0x02) counts as the acknowledgement too.
4. **Get back in step (§8.4)**: send a probe, and another for every message that doesn't answer
   one, until a probe is answered; then read the answers to the probes sent after it. Only then
   is the connection idle: the request ends as "cancelled".
5. If steps 2-4 take longer than a grace period (`cancelTimeoutMs`, 5 s by default), destroy
   the socket; the session is unusable (`ECANCEL_TIMEOUT`).

A `DONE` with `DONE_ATTN` when no attention was sent is a protocol error (`EPROTOCOL`), never a
response: taking it for one would put every later request one answer out of step.

### 8.3 Edge cases (LIVE L6)

| Situation | What ASE 16 did |
|---|---|
| Attention while the connection is idle (previous response fully read) | replied with a separate message `DONE(ATTN)` (count from the last statement). The client must consume it before or as part of the next request — so never send an attention when idle, or track it as pending |
| Request completes just as the attention is sent (race) | two messages: the normal complete response, then `DONE(ATTN)` |
| Attention during `waitfor` | immediate `DONE(ATTN)`; **but now and then only when the `waitfor` ends** (L18, both servers: 16 of 3 000 `waitfor delay '00:00:03'` cancelled in the same tick as the send or the next, acknowledged after ~2.95 s; none of 300 cancelled 0-100 ms later). Sending the attention again every 300 ms didn't hurry it (25 of 3 000, all still at the end). A driver has to wait, or give up after its cancel timeout |
| Attention during a large select | ≤ 2 more full packets, then `… ROW DONE(ATTN)` in the final packet |
| Next request after an acknowledged cancel | usually works normally; **not always**: §8.4 |
| Attention in the same TCP write as a one-packet request (L18) | 16.0 and 15.7: a lone `DONE(ATTN)`, the request never run; or, when the server was quicker, the whole response and then `DONE(ATTN)` in a message of its own |
| Attention while the server still reads a multi-packet request (L18; the spec says it reads to EOM first, FS p.22) | **the request is cut short** at a packet boundary. 16.0: `EED 4224` "An interruption occurred…" (class 16) + `EED 3618` (class 10) + `DONE(ERROR\|ATTN)`, or the error of parsing the truncated text (113 for a comment left open, 105 for a string) + `DONE(ERROR\|ATTN)`. 15.7: a lone `DONE(ATTN)`. **Nothing of the cut request runs**: a statement built so that any truncation at a packet boundary would insert a row inserted none in 600 cancels on each server, ATTN sent 0-15 ms after the request. An open transaction stays open (`INXACT` on the ack), despite 3618's wording |
| Attention during a transaction (L18) | while a `waitfor` or `select` runs: `DONE(INXACT\|ATTN)`, `@@trancount` unchanged. While DML runs: often the whole transaction is rolled back, `DONE(ATTN)` with TranState 3 and no `INXACT`, no message (§8.1) |

Notes: a cancel does not undo statements that had finished, but it can roll back the
transaction they ran in (above); a driver should say so when a transaction open before the
request is gone after it (the driver adds it to the cancel's error message). Cursors: the spec
recommends `CURINFO(INQUIRE)` afterwards (FS p.22–23). AdoNetCore treats a header with ATTN/ATTNACK as "cancelled" and synthesises a
`DONE(ATTN)` (`adonet/Internal/TokenReceiveStream.cs:190`, `adonet/Internal/TokenReader.cs:41-49`);
with ASE 16 that header bit never comes, so it relies on the real DONE. FreeTDS's TDS 5 cancel
handling just reads until a DONE with the cancelled flag (`freetds/src/tds/token.c:2560-2590`).

### 8.4 After the acknowledgement: getting back in step (LIVE L18)

**The acknowledgement is not always the last thing the server says about a cancel**, and a
driver that sends its next request straight after it will sometimes read the wrong answer.
Seen on both servers, with every attention status byte, with jConnect-style timing or not:

| Server | What happens after `DONE(ATTN)` | When |
|---|---|---|
| ASE 15.7 | **one more message, a bare `DONE(FINAL)` nobody asked for**, within ~10 ms (`INXACT` set inside a transaction) | after a cut multi-packet request (13-25 % of them), and now and then after a cancel in the middle of a result or of a one-packet request (1-6 %) |
| ASE 15.7 | **the next LANGUAGE command is thrown away**, answered with a bare `DONE(FINAL)`: no rows, no error, nothing run. An OPTIONCMD sent before it is answered normally and doesn't clear the state | after a request cut short inside a string literal (every time, 140 of 140; with the stray `DONE` on top in 10 more) |
| ASE 16.0 | **the next request of any kind is thrown away**, answered with a bare `DONE(FINAL)` (seen for LANGUAGE and OPTIONCMD); it stays so until a request arrives, however long that takes | 1-8 % of cancels of every kind: a `waitfor`, a one-row select, the middle of a result, a cut request |

Taken for the next request's response, the stray `DONE` leaves every later request reading the
answer to the one before it; a request thrown away is an `insert` that silently never ran.
Neither server says anything else, and the count of such cancels is far from negligible: in
1 200 cancels per server across request kinds, 2-10 % needed more than one probe (below).

The remedy is a round trip whose answer can't be mistaken, after every acknowledgement:

1. Send a **probe**: `select @sybase_ase_node_sync_<n>`, a variable that was never declared,
   numbered as no probe of the session before it.
2. Its answer is `EED 137` (class 15) "Must declare variable '@sybase_ase_node_sync_<n>'." +
   `DONE(ERROR)`: recognised by the message number and the name in its text (a message's
   wording follows the session's language; the name in it is the request's own).
3. A message that answers no probe (the stray `DONE`, or the bare `DONE` that stands for a
   probe thrown away) → send the next probe. Give up after a few (the driver: 6; the servers
   needed 3 at most, for a stray `DONE` and a discarded probe together).
4. Once probe k is answered, the server is past whatever it was doing: read one more message
   for each probe sent after k (each is answered normally), and the connection is in step.

Why that statement: it has to be a **language command** (an OPTIONCMD probe is answered by
15.7 while the next language command is still thrown away), and it has to be answered
whatever state the session is in. A compile error is: 137 comes back, identically on both
servers, under `set noexec on`, `set parseonly on`, `set fmtonly on`, `set nocount on`, `set
rowcount 1`, in chained mode (no transaction begins: the `DONE` has no `INXACT`) and inside a
transaction (which stays open and usable, `@@transtate` 0). A probe that has to *run* (`select
<nonce>`, `print`) returns nothing under `noexec` or `parseonly`, and in chained mode a
`select <nonce>` begins a transaction on 15.7 (not on 16.0).

Evidence the probes suffice (the driver against both servers, `test/integration/cancel.test.ts`
runs a smaller version): 1 200 cancels per server (cut language requests, cut RPCs with a
15 KB parameter, language requests with parameters, a large result, `waitfor`, one-row selects,
leaving a streaming loop), each followed by a request with a marker of its own, as a language
command, an RPC or a language command with parameters in turn. Every marker came back in its
own response. Probes needed per cancel: 16.0: one in 92-98 %, two otherwise. 15.7: one in
94-100 % except after a request cut inside a string (two in 93 %, three in 7 %).
`test/fixtures/captures/driver/` holds one recorded session for each behaviour.

The probe leaves `@@error` at 137 for the next batch to read; nothing else of the session
changes (`@@transtate`, `@@trancount`, options).

SAP's own client doesn't do this: jConnect sends its next request straight after the
`DONE(ATTN)` (`jconnect/cancel.jsonl`), so it is presumably exposed.

---

## 9. Cursors

### 9.1 Tokens (FS p.115–165)

| Token | Layout (after the token byte) |
|---|---|
| CURDECLARE 0x86 | `Length:u16 NameLen:u8 name Options:u8 Status:u8 StmtLen:u16 stmt NumCols:u8 [ColNameLen:u8 col]…` |
| CURDECLARE2 0x23 | `Length:u32 NameLen:u8 name Options:u8 Status:u8 StmtLen:u32 stmt NumCols:u16 […]` |
| CURDECLARE3 0x10 | `Length:u32 NameLen:u8 name Options:u32 Status:u8 StmtLen:u32 stmt NumCols:? […]` (NumCols width not stated — **VERIFY**) |
| CUROPEN 0x84 | `Length:u16 CursorId:i32 [NameLen:u8 name if id=0] Status:u8` (0x01 HASARGS → PARAMFMT? + PARAMS follow) |
| CURFETCH 0x82 | `Length:u16 CursorId:i32 [name] Type:u8 [Row:i32 for ABS(5)/REL(6)]`; types 1 NEXT, 2 PREV, 3 FIRST, 4 LAST |
| CURINFO 0x83 | `Length:u16 CursorId:i32 [name] Command:u8 Status:u16 [RowCount:i32 if 4 bytes remain]` |
| CURINFO2 0x87 | `… Command:u8 Status:u32 RowCount:i32 RowNum:i32 TotalRows:i32` |
| CURINFO3 0x88 | `… Command:u8 Status:u32 RowNum:i32 TotalRows:i32 [RowCount:i32 if Status & ROWCNT]` |
| CURUPDATE 0x85 | `Length:u16 CursorId:i32 [name] Status:u8 TableLen:u8 table [StmtLen:u16 stmt]` + KEY (+ PARAMFMT/PARAMS) |
| CURDELETE 0x81 | `Length:u16 CursorId:i32 [name] Status:u8 TableLen:u8 table` + KEY |
| CURCLOSE 0x80 | `Length:u16 CursorId:i32 [name] Options:u8` (0x01 = deallocate) |

Declare options: `0x01 RDONLY, 0x02 UPDATABLE, 0x08 DYNAMIC` (declared on a prepared
statement id), `0x10 IMPLICIT`, CURDECLARE3 adds `0x04 SENSITIVE, 0x20 INSENSITIVE, 0x40
SEMISENSITIVE, 0x80 KEYSETDRIVEN, 0x100 SCROLLABLE`. CURINFO commands: `1 SETCURROWS, 2 INQUIRE,
3 INFORM, 4 LISTALL`; status bits `0x01 DECLARED 0x02 OPEN 0x04 CLOSED 0x08 RDONLY 0x10 UPDATABLE
0x20 ROWCNT 0x40 DEALLOC` (+ scroll bits in the 4-byte forms).

### 9.2 Lifecycle (LIVE L10, with `TDS_REQ_CURINFO3` granted)

```
CURDECLARE(c1, RDONLY, "select name, dbid from master..sysdatabases")
    -> CURINFO3(id=0x005c0001, INFORM, status DECLARED|CLOSED|RDONLY, rownum 0, total -1) DONE
CURINFO(name c1, SETCURROWS, ROWCNT, 2)  -> CURINFO3(... ROWCNT, rowcount 2) DONE
CUROPEN(c1)                               -> ROWFMT2 CURINFO3(OPEN|RDONLY) DONE
CURFETCH(c1, NEXT)                        -> ROW ROW DONE(COUNT,2)      (repeat)
CURCLOSE(c1, DEALLOC)                     -> CURINFO3(CLOSED) CURINFO3(DEALLOC) DONE
DECLARE+OPEN+FETCH in one request         -> CURINFO3 DONE(MORE) ROWFMT2 CURINFO3 DONE(MORE) ROW DONE
```
Parameterized cursors use named host variables in the statement (`where dbid > @d`, status
HASARGS + PARAMFMT at declare, PARAMFMT + PARAMS at open); `?` was a syntax error (LIVE L10).
Cursor rows are not marked by anything special — they are ordinary ROWs following the cursor's
ROWFMT, which is sent at open time.

### 9.3 Does v1 need cursors?

No. go-ase uses cursors for every `Query` by default (`go-ase/conn.go:143-161`) and its README
warns this may be slower; AdoNetCore, thda, jTDS and the default jConnect path stream plain
language results. With plain results ASE pushes the whole result set, blocking on the socket
when the client stops reading — so socket back-pressure gives bounded memory. Cursors add
state, extra round trips (one per fetch block) and cancel complications (FS p.23). Their real
benefits — interleaving other commands on the same connection between fetches, scrolling, and
positioned update/delete — are v2 features. Do keep the cursor tokens in the parser table so a
stray CURINFO never breaks the stream.

---

## 10. Bulk copy

How it works on ASE (FreeTDS `freetds/src/tds/bulk.c` + LIVE L12):

1. The login record must allow bulk copy (the `ldmpld` byte of the login record = 0;
   FreeTDS writes `!bulk_copy` there, `freetds/src/tds/login.c:906`). With our default (1) the
   `insert bulk` statement fails with 4805 "front end tool … does not support … bulk insert"
   (LIVE L12). Request capability `TDS_REQ_BCP` (5) too. *(Login-record detail: coordinate with
   the login document.)*
2. Optionally `select * from t` with `set fmtonly on` to get the column formats
   (`freetds/src/tds/bulk.c:93-130`), and check the lock scheme (`sysstat2 & 0x8000` =
   datarows/DOL), which changes the row image format (`freetds/src/tds/bulk.c:231-330`).
3. LANGUAGE `insert bulk <table>`. ASE answers (LIVE L12) with a narrow `ROWFMT` describing the
   physical row layout — columns `minlen, maxlen, colcnt, name, colid, type, length, status,
   offset, dflt, prec, scale` — one ROW per table column (variable-length columns have negative
   offsets −1, −2…), possibly a second result with default values, and `DONE(INXACT)`.
4. The client switches to packet type `TDS_BUF_BULK` (7) and streams rows in ASE's **internal
   on-disk row format**: per row a 2-byte length, then the row image — variable-column count,
   fixed columns at their offsets, row length, variable columns, an offset table stored in
   reverse with an optional high-byte "adjust" table, extra 4 leading bytes for DOL tables —
   followed by text/image values sent separately against 16-byte text pointer placeholders
   (`freetds/src/tds/bulk.c:544-640`, `:783-900`). Numeric values use the server's internal
   numeric format. The last packet has EOM.
5. ASE answers `DONE(COUNT, rows)` (LIVE L12: an empty bulk stream → `DONE(COUNT,0)`); errors
   arrive as EEDs. Identity columns need `set identity_insert` / TDS_OPT_IDENTITYON handling
   (FS p.55–57).

"Fast" vs "slow" BCP is a server-side distinction (fast = minimally logged, possible when the
table has no indexes/triggers and `select into/bulkcopy` is enabled on the database); the
protocol is identical.

**Complexity estimate:** high — 2–4 engineer-weeks including tests: re-implementing ASE's row
layout for APL and DOL tables, every datatype's storage form, NULL/variable-column offset
tables, text pointers and LOB streaming, identity/default handling, and error recovery mid-load.
**v1 alternative:** batched parameters (`LANGUAGE` status `0x05` + one PARAMFMT + N PARAMS,
capability 99) — verified LIVE (L13), one round trip for N rows, minimal code. Done as
`executeMany()` (§2.4).

---

## 11. Other topics

### 11.1 TDS_MSG outside login

`0x65 | Length:u8 | Status:u8 (0x01 = PARAMFMT/PARAMS follow) | MsgId:u16` (FS p.257). After login
ASE may use it for connection migration (`TDS_MSG_MIG_REQ 17`, `MIG_CONT 19`, `MIG_IGN 20`,
client answers `MIG_SYNC 18`/`MIG_FAIL 21`) and HA failover — only if the client requested
`TDS_REQ_MIGRATE` (89) / `TDS_CAP_CLUSTERFAILOVER` (81). Don't request them in v1; parse and
ignore MSG (it is self-delimiting; consume a following PARAMFMT/PARAMS when status = 1). A
client-sent MSG is acknowledged with DONE (FS p.259).

### 11.2 Event notifications

Pre-5.0: `EVENTNOTICE(name)` + `RETURNVALUE…` + `DONE(EVENT|FINAL)` in a RESPONSE message. 5.0
(with request cap `TDS_REQ_URGEVT` 44): a separate message of packet type `TDS_BUF_URGENT` (16)
with status `EVENT|EOM`, containing `EVENTNOTICE PARAMFMT PARAMS DONE(EVENT)` (FS p.25–27).
They come from Open Server registered procedures; ASE has no `sp_reg*` procedures (checked in
`sybsystemprocs`), so they are not expected. Defensive handling: a message with packet type 16
must be processed out-of-band (it is not part of the current response).

### 11.3 TDS_KEY

Server → client only after a cursor update changes a key (`ROWFMT` describing the key + `KEY`);
client → server after `CURUPDATE`/`CURDELETE` to identify the current row (FS p.231). Not needed
without cursors.

### 11.4 Transactions

* Unchained mode (ASE default, `@@tranchained = 0`): every statement autocommits;
  `begin tran` … `commit tran` / `rollback tran` for explicit transactions. Chained mode
  (`set chained on`, or OPTIONCMD 25): the first DML **or select** implicitly begins a
  transaction (LIVE L15: `select` returned `DONE(INXACT|COUNT)`, `@@trancount = 1`); it lasts
  until `commit`/`rollback`. A select that reads no table begins none: `select @@trancount,
  @@tranchained` right after `set chained on` returns `0, 1` with `DONE(COUNT)`, no INXACT
  (fixtures `jconnect/tx`, `jtds/tx`).
* `set chained` is refused inside a transaction (226, LIVE L15). DDL inside a transaction is
  restricted per database option (`create table` in tempdb inside `begin tran` → 2762, LIVE L2).
  Batch-aborting errors roll the transaction back (LIVE L2).
* How clients map autocommit: jConnect `setAutoCommit(false)` → `set CHAINED on`, `commit` /
  `rollback` as language commands, `setAutoCommit(true)` → `set CHAINED off` (CAP-jconnect).
  AdoNetCore: `SET TRANSACTION ISOLATION LEVEL n` + `BEGIN TRANSACTION`, `COMMIT TRANSACTION`
  (`adonet/AseTransaction.cs:95-130`). thda: OPTIONCMD isolation + `begin tran`,
  `if @@trancount > 0 commit tran` / `… rollback tran` (`thda/session.go:409-423`). go-ase:
  `begin transaction` then queues an OPTIONCMD isolation that only goes out with the next request
  (`go-ase/transaction.go:77-90`), and its isolation constants start at 1
  (`go-dblib/isolationlevels.go:17-18`) — read committed would be sent as 2.
* LIVE (M8.1, 16.0 SP03 and 15.7 ESD#1, both modes unless said):
  * `commit tran` and `rollback tran` with no transaction open do nothing: no message, no error,
    `DONE(FINAL)`. So a driver can always send them; no `if @@trancount > 0` guard is needed (and
    on 15.7 in chained mode a `select @@trancount` would itself begin a transaction).
  * `set transaction isolation level N` is accepted inside a transaction, and the level **stays
    with the session** after it commits or rolls back (`@@isolation` 3 after `begin tran`, `set
    … 3`, `rollback`). A driver that gives one transaction its own level must set the session's
    back.
  * `use <db>` is accepted inside a transaction, and the database stays changed after a rollback.
  * `save tran x` with no transaction: EED 628 (class 16). `rollback tran <name>` for a savepoint
    the transaction doesn't have: EED 6401 (class 16), the transaction stays open. Savepoint names
    can be bracket-quoted (`save tran [my sp]`), and double-quoted with `quoted_identifier` on.
  * Nested `begin tran`: `@@trancount` 2; `commit tran` brings it to 1 (nothing committed yet);
    `rollback tran` undoes everything (0). The same in chained mode: an explicit `begin tran` on
    top of the implicit transaction makes 2.
  * A duplicate key inside `begin tran`: `EED 2601` … `EED 3621` `DONE(ERROR|INXACT|COUNT)`
    TranState 4; the transaction and the rows inserted before stay. `select convert(int, 'abc')` inside
    `begin tran`: `DONE(ERROR)` TranState 3, no INXACT, `@@trancount` 0, the earlier insert gone
    (an error that aborts the batch rolls the transaction back).
  * Chained mode on 15.7: `select @@trancount, @@tranchained` right after `set chained on` returns
    `1, 1`: on 15.7 any `select`, even of variables, begins a transaction (16.0: `0, 1`). `set
    chained off` is then refused (226) until the transaction ends. `rollback tran` followed by `use
    <db>` begins none on either server.
* What the driver does (D45): stays in unchained mode unless `session.chained`; sends `set
  transaction isolation level <session.isolationLevel>` (default 1) in the setup batch;
  `beginTransaction()` is `begin tran`, or `set transaction isolation level N` + `begin tran` in
  one request; `commit()` is `commit tran`, plus `if @@trancount = 0 set transaction isolation
  level <session's>` when the transaction set its own (so an inner commit of nested ones leaves
  the outer's level; the `if` begins no transaction, in chained mode on 15.7 either, LIVE);
  `rollback()` is `rollback tran`, plus the plain `set` in that case. `transaction(fn)` sends
  `begin tran` when its turn comes and no transaction is open (one open is `ETRANSACTION`: it
  won't commit work it didn't begin), nests through its own connection with `save tran
  sybase_ase_node_sp_<n>`, and refuses that connection's requests once the server no longer has
  the transaction open (after a server rollback ASE would run them in autocommit). "Transaction
  open" comes from the `DONE_INXACT` of each response's last DONE. The pool's reset sends
  `rollback tran` when INXACT was last seen, and `use [<db>]` when the database changed (D46).

### 11.5 Text size and other session defaults

`@@textsize` defaults to 32768 bytes (LIVE L7 baseline), so `text/image/unitext` values are
silently truncated by default. Clients raise it: jConnect and jTDS send `set textsize 2147483647`
right after login, AdoNetCore uses OPTIONCMD TEXTSIZE with a configurable default 32768
(`adonet/Internal/ConnectionPool.cs:69-70`).

### 11.6 What clients send right after login

| Client | Post-login requests |
|---|---|
| jConnect | `DBRPC sp_mda (1, 9)` (metadata-access version), `LANGUAGE "set quoted_identifier on set textsize 2147483647"`, `LANGUAGE "use @p0"` + param (when a database is configured), `DBRPC sp_sql_type_name(…)`, `DBRPC sp_drv_iscasesensitive` (CAP-jconnect) |
| jTDS | `SET TRANSACTION ISOLATION LEVEL 1 / SET CHAINED OFF / SET QUOTED_IDENTIFIER ON / SET TEXTSIZE 2147483647` in one batch (CAP-jtds) |
| AdoNetCore | `USE <db>` (language), OPTIONCMD TEXTSIZE, optional OPTIONCMD ANSINULL (`adonet/Internal/ConnectionPool.cs:69-76`, `adonet/Internal/InternalConnection.cs:285-309`, `:538-578`) |
| go-ase | `use <db>` only (`go-ase/conn.go`, `NewConnWithHooks`) |
| thda | `use <db>` only (`thda/session.go`, end of `login`) |
| isql | nothing (CAP-isql) |

Recommended default init batch (one LANGUAGE request, configurable): `set textsize 2147483647`,
`set chained off`, optional `set quoted_identifier on` (jConnect/jTDS turn it on; it changes how
double-quoted strings are parsed — make it an option), optional `set transaction isolation
level`, then `use <db>` (quote the name or pass it as a parameter like jConnect). The driver
sends `set textsize 2147483647`, `set quoted_identifier on`, `set chained off`,
`set ansinull off`, `set transaction isolation level 1` and `use [<db>]` (PLAN D22, D45).

Quoting the database name (LIVE, ASE 16.0 SP03 and 15.7 ESD#1): `use [name]` works whatever
`quoted_identifier` is set to, and `]]` inside brackets stands for `]` (`use [we]]ird]` reached
database `we]ird`); `use "name"` is a syntax error (102) while `quoted_identifier` is off.

### 11.7 Output buffering and streaming

ASE fills a packet before sending it (LIVE L11: `select 1 waitfor delay '00:00:03' select 2`
delivered everything after 3 s in one packet; a large `syscolumns` cross join streamed 22 652
full 2048-byte packets in ~1.1 s, the first ones within milliseconds). So: emit rows to the application as soon as each packet is decoded, apply
back-pressure by pausing socket reads, and do not expect real-time `print` output.

Pausing socket reads is enough: the server simply waits on TCP's window and carries on when
reading resumes, with no timeout seen (LIVE, M6.1, 16.0: 1M rows from a `spt_values` cross join
to a reader sleeping 1 ms every 5 000 rows; RSS grew 14 MB with reads paused past 1 000 waiting
rows, 193 MB without pausing).

---

## 12. Discrepancies between implementations, and open questions

### 12.1 Discrepancies (with what ASE 16 actually does)

| Topic | Spec | go-dblib / go-ase | AdoNetCore | thda | FreeTDS | ASE 16 LIVE |
|---|---|---|---|---|---|---|
| DYNAMIC2 value | 0x62 (p.75) / 0xA3 (p.17 list) | 0x62 | 0x62 | 0x62 | **0xA3** | 0x62 |
| ROWFMT length field | 2 bytes | **4 bytes** (`packageRowFmt.go:26`) | 2 | 2 | 2 | 2 |
| DONE TranState meaning | 1 succeed, 2 progress, 3 stmt abort, 4 tran abort | 1 progress, 2 completed, 3 fail, 4 stmt fail | = spec | 0 none,1 succeed,2 progress,3 abort | ignored | = go-dblib (§5.5) |
| DONE bit 0x40 | DONE_EVENT | DONE_EVENT | DONE_EVENT | "procCount" | — | set on every DONEINPROC |
| EED TranState | same table as DONE | raw u16 | TranState enum | — | ignored | raw `@@transtate` (different encoding from DONE) |
| OPTIONCMD numbering | spec table | sequential (wrong ≥ 11) | spec (to 48) | spec-like | spec to 35, different 36–38 | spec (25 = CHAINXACTS) |
| OPTIONCMD int args | XDR (network order) | — | little-endian | — | — | client byte order |
| DYNAMIC StmtLen on EXEC/DEALLOC | present, 0 | omitted | n/a | — | present | both accepted |
| DYNAMIC ACK type | 0x20 | checks bit 0x20 | n/a | — | requires == 0x20 | == 0x20 |
| Bare PREPARE (no `create proc`) | client adds prefix if DYNPROC | always adds | n/a | always adds | adds if DYNPROC granted | executes immediately; with `?` → server task SIGSEGV |
| DESCIN/DESCOUT | supported with PROTO_DYNAMIC | not used | — | — | — | error 3813 |
| Attention ack | NORMAL packet with ATTNACK bit | — | header bit **or** DONE_ATTN | — | DONE with cancel flag | RESPONSE packet, no ATTNACK bit, DONE(ATTN), token-aligned |
| Procedure completion | DONEPROC | handles both | handles both | handles both | handles both | outermost RPC ends with DONE; dynamic EXEC ends with DONEPROC |
| Output params | PARAMFMT/PARAMS unless NOPARAM | PARAMFMT/PARAMS | PARAMS only | PARAMFMT | both | PARAMFMT2/PARAMS with WIDETABLE; RETURNVALUE without |
| EED extra data (status 1) | PARAMFMT/PARAMS after EED | passed to caller | treated like output params | — | consumed | PARAMFMT (narrow) + PARAMS + DONE(MORE) |
| Unknown-token skipping | class rules | consumes the rest of the buffer (`package.go:95`) | class rules (`CatchAllToken.cs`) | table of known tokens | closes connection | — |
| TDS_ERROR/INFO | obsolete | parsed | not parsed | parsed (INFO) | parsed | only with RES_NOEED |
| Isolation level codes | 0–3 | 1–4 (`isolationlevels.go:18`) | via SQL | OPTIONCMD | — | 0–3 |

### 12.2 Open questions — VERIFY LIVE

| # | Question | Suggested experiment |
|---|---|---|
| V1 | Exact NumCols width in CURDECLARE3 (1 or 2 bytes?) | send CURDECLARE3 with `NumCols` as u8 and as u16 (0 columns) and see which ASE accepts; or capture jConnect with scrollable `ResultSet.TYPE_SCROLL_INSENSITIVE` |
| V2 | Does severity ≥ 19/20 close the connection, and what tokens precede the close? | `raiserror` cannot exceed 16; use a fatal condition in a scratch DB. **Partly answered (LIVE, 16.0 and 15.7):** `kill <spid>` from a second session makes the server close an idle session's TCP connection with no token first, so the client sees only the close (integration test "a killed session"). A session killed mid-request is still to check |
| V3 | Effect of `TDS_RES_CUMULATIVE_DONE` (71) and `TDS_DONE_CUMULATIVE` (0x80) | granted but no difference in L16; try nested procs with `set nocount on`, and multi-row RPC batches (`TDS_REQ_RPC_BATCH` was refused) |
| V4 | Can `TDS_EED_INFO` (status 2) appear without HA/cluster features? | only with `TDS_CAP_CLUSTERFAILOVER`; needs a cluster edition — out of scope; keep the "hide" rule |
| V5 | ASE 15.x behaviour for the same matrix (ROWFMT2 default, RETURNVALUE, attention ack, transtate encoding) | rerun Appendix A experiments against an ASE 15.7 image if one is available. **Attention answered (LIVE L18):** 15.7 acknowledges as 16.0 does, and differs in what follows the ack (§8.4) |
| V6 | Behaviour of `TDS_DYNAMIC_SUPPRESS_FMT` with `TDS_RES_SUPPRESS_FMT` (62) and `TDS_DYNAMIC_SUPPRESS_PARAMFMT` (104) | prepare, execute twice with the bits set, check whether ROWFMT2 is omitted / PARAMFMT may be omitted (jConnect does the latter) |
| V7 | ~~Attention while the client is still *sending* a large request (multi-packet LANGUAGE)~~ | **Answered (LIVE L18, 16.0 and 15.7)** for an attention that follows the whole request: the server does *not* read to EOM first (FS p.22). It cuts the request short, runs nothing of it, and may then answer out of step (§8.3, §8.4). The driver never puts an attention between the packets of a request, so a request truncated by the client itself stays untested |
| V8 | Statement-cache interaction: are parameterized language batches with different literal types cached separately? | `sp_configure 'statement cache size'`, run the same parameterized text twice, check `sp_monitorconfig 'statement cache size'` / `monCachedStatement` |
| V9 | ~~Whether `PARAMFMT` (narrow) from the client is enough for long strings (>255) or PARAMFMT2 is required~~ | **Answered (LIVE, M5.3, 16.0 and 15.7):** PARAMFMT is enough. A LONGCHAR or LONGBINARY parameter is cut to 16 384 bytes under either format (70 000 bytes sent in each), so values past that go as BLOB, which PARAMFMT describes too (02 §3.9, §3.13) |
| V10 | Exact meaning of `0x10` (UPDATABLE) on ordinary ROWFMT2 columns | compare with a read-only view and an updatable cursor |

---

## Appendix A — live experiments (ASE 16.0 SP03 PL02, little-endian client, packet 2048)

| ID | What was sent | Key observations |
|---|---|---|
| L1 | multi-statement batches, print, DDL/DML, `set nocount`, compile/runtime errors, raiserror, dup key, empty batch | §2.3, §5.4–5.7; dup key → EED status 1 + PARAMFMT/PARAMS + DONE(MORE) + EED 3621; empty batch → DONE(FINAL) |
| L2 | `begin/commit/rollback`, errors inside transactions, `@@transtate` | DONE TranState 1/2/3/4 mapping; EED TranState = `@@transtate`; divide-by-zero rolls back |
| L3 | procedures via language and DBRPC/DBRPC2, named/positional/output params, nested procs, missing proc, `sp_executesql` | §3.3; outermost RPC ends with DONE; RETURNSTATUS before PARAMFMT2; DONEINPROC always has 0x40; no sp_executesql |
| L4 | LANGUAGE + PARAMFMT/PARAMFMT2 + PARAMS: naming, unused params, `?`, output flag, use in exec, 300/1024/2048/2049 params | §2.2 rules (3801, 102, 137) |
| L5 | DYNAMIC/DYNAMIC2 prepare/exec/dealloc/exec-immediate, ids, errors, describe | §4; ACK = 0x20; bare prepare executes or crashes (SIGSEGV logged); DESCIN/DESCOUT → 3813 |
| L6 | attention during waitfor, during large result, during RPC, while idle, race | §8 |
| L7 | OPTIONCMD SET/LIST/DEFAULT, byte order, option numbers; `set` statements vs ENVCHANGE; OPTIONCMD+LANGUAGE in one request | §7 |
| L8 | capability matrix: no response caps (CONTROL), no WIDETABLE, NOWIDETABLES, NOXNLDATA, NOEED, NOPARAM, SUPPRESS_DONEINPROC (refused), COLUMNSTATUS (refused), CUMULATIVE_DONE | §1.3, §3.3, §5.1, §6.2 |
| L9 | COMPUTE BY / COMPUTE, ORDER BY, FOR BROWSE, message variants, system proc | ALTNAME/ALTFMT/ORDERBY/ALTROW, TABNAME/COLINFO + hidden columns |
| L10 | CURDECLARE/CURINFO/CUROPEN/CURFETCH/CURCLOSE, parameterized cursor, batched declare+open+fetch | §9.2; CURINFO3 layout confirmed |
| L11 | timing of packet delivery around `waitfor`, large result | §11.7 |
| L12 | `insert bulk` with ldmpld=1 (4805) and 0 (column-layout result), empty bulk packet | §10 |
| L13 | LANGUAGE status 0x05 and DYNAMIC EXEC status 0x05 with 3 PARAMS rows | batched parameters work; caps 98/99 granted, 100 refused |
| L14 | ROWFMT2 label/catalog/schema/table/column fields | §5.1 |
| L15 | chained mode: select/insert/commit, `set chained` in tran, ATTN during RPC | §11.4, §8.1 |
| L16 | response cap 71 (CUMULATIVE_DONE) vs none, DML batch and RPC | no observable difference |
| L18 | (M6.2, 16.0 and 15.7; `tools/tdsprobe`, then the driver) attention: status bytes 0x01/0x04/0x05; in the same write as a request of 1, 2, 5 and 42 packets and 0.3-15 ms after it; inside a transaction; while idle; racing completion; in the middle of results; what follows the ack (stray DONE, discarded requests), with OPTIONCMD and SQL probes; OPTIONCMD LIST and `select @undeclared` under noexec, parseonly, fmtonly, chained mode, in a transaction | §7.2, §8.1, §8.3, §8.4; the ack keeps INXACT; a cut request never runs; the connection is in step only after a probe is answered |
| L17 | (M5.4, 16.0 and 15.7) DBRPC: output order, names and case, unflagged and wrongly flagged outputs, in/out values, declared sizes (VARCHAR/LONGCHAR/CHAR/NUMN/LONGBINARY) of outputs, RETURNVALUE without WIDETABLE, nested procedures, errors (raiserror, dup key, 249, 241, 201, 2812), DBRPC2 and qualified names, BLOB parameters by usertype, bit parameters, numeric parameters of other sizes named and positional into a table | §3.1-3.3; BLOBs need usertype 19/20/36 in a call; bit is never NULL; 16.0 misreads named numerics of another size |

## Appendix B — capabilities used by the probe

Request bits requested: 1, 2, 4, 5–9, 10–32, 40, 44, 45, 46, 49–52, 59, 61–67, 71, 72, 74–80, 82,
83, 85, 86, 87, 93, 94 (+47/48/58/98–100/102 in specific runs). ASE 16 refused 4 (MSTMT), 50
(DATA_BITN), 75 (CSR_SENSITIVE), 58 (DATA_COLUMNSTATUS), 100 (RPC_BATCH), and accepted the rest.
Response bits: 67 (`TDS_RES_NO_TDSCONTROL`) by default; 2, 3, 45, 61, 63 (refused), 70, 71 tested
individually. Bit numbering and mask layout: the login document (mask bytes are most-significant
first; bit N lives in byte `len-1-N/8`, bit `N%8`).
