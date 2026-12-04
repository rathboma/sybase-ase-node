# Testing strategy

A wire-protocol driver fails in subtle ways: off-by-one lengths, wrong byte
order, a token split across a packet boundary, a value that decodes but is
wrong by a few microseconds. So the test strategy has four layers, from
cheapest to most realistic. Every milestone in [`PLAN.md`](PLAN.md) states
which layers its acceptance criteria use.

## 1. Unit tests (no server): `npm test`

Pure tests of the sans-I/O core (`src/protocol`, `src/types`, `src/charset`,
`src/sql`):

- **Codec tests**: hand-built byte arrays for each token and data type,
  covering both byte orders and edge values (min/max, NULL, empty, max
  length, negative zero for numerics, leap days, 23:59:59.997...).
- **Chunking tests**: every parser test also runs with the input split at
  *every* byte boundary, and in 1-byte chunks. Use the shared helper
  (`test/helpers/chunked.ts`) instead of writing ad-hoc loops.
- **Fuzz/robustness**: random truncation and corruption of fixtures must
  produce an `EPROTOCOL` error (or `NEED_MORE_DATA` for truncation), never an
  infinite loop or an uncaught exception. `test/unit/fuzz/` (M6.3, fast-check):
  - `protocol.test.ts` takes every capture's server side, corrupts it (bytes
    flipped or set to edge values, junk inserted, bytes dropped, the end cut
    off) either as received, framing and all, or in one message's payload
    framed again, so the corruption reaches the tokens; feeds it through
    `PacketReader` and `TokenStreamParser` with the driver's decoders and a
    random type mapping; and expects tokens, a wait for more or `EPROTOCOL`,
    the same however the bytes are chunked.
  - `session.test.ts` sends a corrupted response from a capture to a
    connection on a scripted server, then closes, cancels, or both, and
    expects every request to settle with what happened (a result,
    `ESERVER`, `ECANCEL`, `ECLOSED`, `EPROTOCOL`, `ECHARSET`), a connection
    that read something it can't make sense of to be closed and say so
    once, and one still open to answer the next request with its own
    response (a marked row). A request may wait for the rest of a packet
    or message the corruption cut short, so the server hangs up on one
    still waiting; that must then fail as cut off part-way (`ECLOSED`, the
    framing error as its cause): failing as closed between messages, it
    was waiting on a response that had ended.

  Each case has a time limit. `withinTime()` in `test/helpers/fuzz.ts`
  runs a protocol case under Node's vm watchdog, which stops even a
  synchronous infinite loop; a session case races a timer, which catches a
  request that never settles but not a synchronous loop (the parser's are
  the protocol cases' to find). `npm test` runs some 5 100 cases from a
  fixed seed in a few seconds. `FUZZ_RUNS=2000 npm run test:fuzz` runs
  that many per property (some five minutes), from a new seed each time
  unless `FUZZ_SEED` is set; a failure prints the seed and path, and
  `FUZZ_SEED` with `FUZZ_PATH` replays it.

Helpers (`test/helpers/`):

```ts
import { drainAll, parseAllSplits } from '../helpers/chunked.ts';
import { loadCapture } from '../helpers/captures.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';
import { NODE_SPIKE_CAPABILITIES, NODE_SPIKE_LOGIN } from '../helpers/node-spike.ts';
import { doneBytes, eedBytes, parseTokens, tokenBytes } from '../helpers/tokens.ts';
import { FakeServer, serverMessage } from '../helpers/fake-server.ts';

// Runs the parser whole, split in two at every byte, and in 1-byte chunks;
// fails naming the first split that disagrees. Errors must agree too.
expect(parseAllSplits(bytes, drainAll(() => new TokenStreamParser({ decoders, context })))).toEqual([...]);

// Packets, messages per direction (reassembled up to EOM) and byte order.
const { messages, byteOrder } = loadCapture('jconnect/select1');

// The golden plaintext login and the inputs that produced it: our
// encoders must reproduce it byte for byte.
const golden = loadCapture('node-spike/login-select1').messages.c2s[0];
encodeLoginMessage(NODE_SPIKE_LOGIN, NODE_SPIKE_CAPABILITIES);

// Skips its tests unless ASE_HOST is set; serverConfig has the env + defaults.
describeIntegration('...', () => { ... });

// A hand-made token (length prefix filled in), parsed with the driver's
// decoders at every split. The decoders are strict here: one that leaves
// part of a token unread fails, since on known data that is a misread layout.
expect(parseTokens(tokenBytes('be', TokenCode.MSG, (w) => w.u8(1).u16(30)), 'be')).toEqual([...]);

// A scripted server for the session layer, no ASE needed: hand its stream
// over through the `socket` hook; it answers each client message as the
// script says (captured packets, or tokens built with doneBytes, eedBytes,
// loginAckBytes, envChangeBytes), a packet or a byte at a time.
const server = new FakeServer((message, index) =>
  index === 0 ? { packets: capture.messages.s2c[0].packets.map((p) => p.bytes) }
              : { packets: serverMessage([doneBytes('le')]) });
const conn = await connect({ host: 'fake', user: 'u', socket: server.socket });
server.received; // the client's messages: type, payload, packet lengths

// The same with the login, setup and logout already scripted
// (test/helpers/connections.ts): `answer` gets each request's SQL and
// returns its response's tokens, or null to stay silent, as a `waitfor`
// would. It acknowledges an attention and answers the probe after it the
// way ASE does, unless told otherwise (a stray DONE, a probe thrown away).
const server = scripted((sql) => (sql.startsWith('waitfor') ? null : [doneBytes('le')]), {
  attention: () => [[doneBytes('le', DoneStatus.ATTN)], [doneBytes('le')]],
});
sent(server); // ['waitfor ...', 'ATTN', 'SYNC 1', 'SYNC 2']: what the client sent, in words

// A scripted server that keeps the transaction state as ASE does
// (test/helpers/fake-transactions.ts): @@trancount, savepoints, the
// isolation level and database, INXACT on the DONEs; `fail` aborts a
// statement, `deadlock` rolls the transaction back, `hang` never answers.
// The pool's unit tests give each connection one through the socket hook.
const { server, state } = transactional();
await conn.transaction((tx) => tx.query('fail'));   // state.trancount === 0
```

`drainAll` adapts any parser with `push(chunk)` / `next()`; for another
shape, pass `parseAllSplits` your own `(chunks) => result` function.
`test/unit/fixtures.test.ts` checks every capture's framing (header lengths,
EOM on every message, byte order per client).

Charset tables: `test/fixtures/charsets/ase157-single-byte.json` holds what
ASE 15.7 makes of every byte of each single-byte client charset;
`src/charset/ase-tables.ts` is generated from it
(`node tools/gen-charset-tables.mjs`), and
`test/unit/charset-tables.test.ts` holds the built-in codecs to every byte
of it (02 §5.4). Regenerate it with `tools/tdsprobe/charset_tables.py` (see
the fixture's README). iconv-lite is a dev dependency, for the multi-byte
codecs. `test/unit/session/without-iconv-lite.test.ts` mocks the loader to
test a missing iconv-lite.

## 2. Capture replay (no server): `npm test`

Golden byte streams recorded from SAP's own clients live in
`test/fixtures/captures/<client>/<scenario>.jsonl` (format: one JSON object
per TDS packet, see `tools/capture-proxy.mjs`). Clients: `isql` (Open Client
16), `jconnect` (jConnect 16, big-endian session), `jtds` (jTDS 1.3.1), and
`node-spike` (the due-diligence spike's golden login, encrypted login and
attention), and `driver` (this driver's own cancels on 16.0 and 15.7,
recorded with `captureTraffic()`: what ASE does after an attention,
docs/protocol/03 §8.4).

- **Server→client replay**: feed the recorded responses through
  `PacketReader` + `TokenStreamParser` and assert the decoded tokens and
  values (e.g. the `alltypes` scenario must decode to exactly the values the
  JDBC driver printed; expected values sit next to the fixture in
  `<scenario>.expected.json`).
- **Client→server comparison**: for deterministic requests (language text,
  RPC with params, attention, logout) our encoder output must equal the
  recorded bytes for the same inputs, modulo documented differences (e.g.
  byte order when comparing against jConnect, the host name and pid in the
  login record).
  Parameters: `test/unit/protocol/params.test.ts` encodes the values of
  `jconnect/prepared`, `jtds/prepared` and `jconnect/params` (one parameter
  of every type jConnect binds) and compares format and data per parameter,
  each documented difference a named patch (jConnect's NUMN length 54, for
  one). Procedure calls: `test/unit/protocol/requests.test.ts` rebuilds every
  DBRPC request in the captures byte for byte, and
  `test/unit/procedure.test.ts` sends `capture_p`'s call as jConnect and jTDS
  did and replays their responses.

  Cancels: `test/unit/cancel.test.ts` replays the clients' `cancel`
  captures (the request gets its recorded `DONE(ATTN)` once the driver's
  attention arrives) and the driver's own, message for message: each
  message the driver sends gets what the server sent before the driver's
  next one, and the driver must send again exactly what it sent then.

To add or refresh fixtures: start the test server, run
`tools/capture-reference.sh <client> <scenario>`, review the diff, and commit
the `.jsonl` along with an updated `.expected.json`. Fixture files must not
contain real credentials: only the docker test passwords.

## 3. Integration tests (docker ASE): `npm run test:integration`

```sh
docker compose -f docker/docker-compose.yml up -d --wait   # ~10 s after the image is pulled
npm run test:integration
```

Uses `ASE_HOST` (default `127.0.0.1`), `ASE_PORT` (5000), `ASE_USER`
(`ase_test`), `ASE_PASSWORD` (`ase_test_pw1`), `ASE_DATABASE`
(`ase_node_test`), `ASE_SA_PASSWORD` (`sybase`). Integration test files are
`test/integration/**/*.test.ts` and are skipped (not failed) when
`ASE_HOST` is unset, so `npm test` stays server-free.

TLS tests (`describeTls`) also need `ASE_TLS_PORT`: an SSL listener on
`ASE_HOST` where the same login works, validated against `ASE_TLS_CA`
(default `docker/tls/ca.crt`). The docker one is the ASE 15.7 server's,
port 5443, which speaks TLS 1.0 only (docs/protocol/01 §8):

```sh
docker compose -f docker/docker-compose.yml --profile tls up -d --wait   # ~35 s
openssl s_client -connect 127.0.0.1:5443 -tls1 -cipher 'ALL@SECLEVEL=0' -CAfile docker/tls/ca.crt </dev/null
ASE_HOST=127.0.0.1 ASE_TLS_PORT=5443 npm run test:integration
```

Its certificate (CN `DKSYBASE`, SANs `localhost`, `127.0.0.1`, `::1`) and
the test CA are committed in `docker/tls/`, with `wrong-ca.crt` for
negative tests and `cn-only.crt` (CN `DB_TEST`, no SANs, as ASE
certificates usually are) for unit tests' TLS servers;
`docker/tls/gen-certs.sh` regenerates them. They expire on
2037-12-31: ASE 15.7 refused every 2038 expiry date tried.

`test/integration/tls.test.ts` covers the `tls` option: login, requests
and results of many packets, a cancel, a slow streamed result, TLS over the
`socket` hook, and each failure as `ETLS`. `tls-endpoint.test.ts` hands
Node's own TLS sockets to the driver through the `socket` hook, to pin
what the option works around (docs/protocol/01 §8.2): TLS 1.0 only, empty
fragments, packets sharing a TLS record. `test/unit/transport/tls.test.ts`
runs the handshake and its failures against TLS servers in the test
process, with the same certificates, a TLS 1.0-only one among them.

Rules:

- Tests create their own objects (temp tables `#t`, or uniquely named objects
  in `ase_node_test` dropped in `afterAll`), and never depend on order.
- Anything touching server configuration (`sp_configure`) runs as `sa`,
  restores the original value in `finally`, and lives in
  `test/integration/serial/`: the `integration-serial` Vitest project, which
  runs one file at a time and only after the `integration` project is done
  (`sequence.groupOrder`), so no other test sees the change.
  `npm run test:integration` runs both. Until result sets can be read (M3),
  wrap `sp_configure` in `set nodata on` / `set nodata off` so it returns no
  rows.
- Each feature gets at least one test that round-trips values through the
  server (insert with params → select → compare), not just reads literals.

## 4. Differential tests against jConnect (opt-in): `npm run test:differential`

SAP's own JDBC driver is the oracle: every query of a corpus runs through
jConnect and through the driver, and the two results are compared value by
value. It catches what replaying fixtures can't: a decoding bug in a value
nobody wrote a golden vector for.

```sh
tools/dev-setup.sh --jconnect                  # once: extracts jconn4.jar (3.3 GB pull) into .cache/jars
RUN_DIFFERENTIAL=1 npm run test:differential   # against ASE_HOST..., the docker defaults otherwise
```

Needs Java 17+ and jConnect (`JCONNECT_JAR`, or `.cache/jars/jconn4.jar`).
Without `RUN_DIFFERENTIAL=1` the tests skip. The pieces, in
`test/differential/`:

- `corpus.ts`: the queries. Literals of every type at its boundaries,
  each also through a nullable column with a NULL; every datetime tick,
  a thousand bigdatetime microseconds and dates from 0001 to 9999; every
  byte as an iso_1 character; Unicode beyond the BMP; LOBs up to 1 MB;
  column metadata; batches with errors; the plain-query items of
  02 §8. Its header lists the rules a case must follow (Latin-1 SQL text,
  nothing session- or time-dependent, a temp table of its own, the errors
  it expects).
- `jconnect.ts`: runs the whole corpus through jConnect in one JVM, on one
  connection: `tools/jdbc-capture/Scenarios.java` in its `corpus` mode, one
  JSON line per result set (`getString()` of each value, binary as hex),
  update count or error.
- `normalise.ts`: **the normalisation table**, every intentional
  difference with its reason: how jConnect's rendering of each type is
  brought to the driver's form (Java's number formatting, `BigDecimal`
  exponents, `Timestamp`'s trimmed fractions, nullable char and binary
  padding...), and where jConnect names a type otherwise. The driver's
  values are compared exactly, never adjusted. A difference the table
  doesn't explain is a bug.
- `jconnect.test.ts`: one test per case, comparing the result sets
  (columns' names, types, nullability, numeric precision and scale; rows;
  values) and the error numbers in order. A case lists the server errors
  it expects (none by default) and jConnect must raise exactly those, so
  a case that fails alike on both sides can't pass while comparing
  nothing. Row counts aren't compared (JDBC gives update counts only for
  statements without rows), nor messages below error severity.

To add a case, add it to the corpus (its header lists the rules) and run
the tests. A new difference is either a bug to fix, or, after checking the
wire (`tools/capture-sql.sh -x` shows what jConnect got), a normalisation
to add with its reason. The runner's own logic has unit tests
(`test/unit/helpers/differential.test.ts`).

## Server matrix

| Server | How | When |
|---|---|---|
| ASE 16.0 SP03, iso_1 | `docker/docker-compose.yml` (blieusong image) | every PR (CI) |
| ASE 16.0 SP03, utf8 | derived image (see M4 in PLAN.md) | every PR once built |
| ASE 16.0 SP02 PL02, iso_1 | `datagrip/sybase:16.0` (3.3 GB; `docker run -p 5016:5000`, server `MYSYBASE`, `sa`/`myPassword`, no test login: run with `ASE_USER=sa ASE_PASSWORD=myPassword ASE_DATABASE=tempdb`) | nightly / manual |
| ASE 15.7 ESD#1, **utf8** | compose profile `ase157` (`datagrip/sybase:15.7`, port 5015, ~35 s boot) | every PR (CI) |
| TLS: ASE 15.7's SSL listener (TLS 1.0) | the same container, port 5443 (profile `tls` starts it too; `docker/tls/`). Native SSL, not a proxy: the 16.0 SP03 image is Express Edition, whose license lacks SSL (docs/protocol/01 §8.1) | every PR (CI, in the 15.7 job) |
| `net password encryption reqd = 1` | `sp_configure` in a serial integration test | every PR |

## CI

`.github/workflows/ci.yml` runs on every PR and on pushes to `main`:

| Job | Runs on | Does |
|---|---|---|
| `check` | ubuntu, Node 22 / 24 / 26 | `npm ci`, `lint`, `typecheck`, `check:package` (builds), unit tests |
| `unit` | macOS and Windows, Node 24 | unit tests |
| `integration` | ubuntu: ASE 16.0 on Node 22 and 24, ASE 15.7 utf8 (and its TLS listener, `ASE_TLS_PORT=5443`) on Node 24 | starts the compose service, `npm run test:integration` |

`.github/workflows/differential.yml` runs the differential tests against
ASE 16.0 nightly and on demand (never on PRs): it extracts jConnect from
`mirror.gcr.io/datagrip/sybase:16.0` on every run rather than keep an SAP
binary in the Actions cache, and uses the runner's Java 17.

The integration job pulls the images from `mirror.gcr.io` (Docker Hub
rate-limits anonymous pulls), retrying a failed pull once, and starts the
server before `npm ci` so it boots while dependencies install. On failure it
prints `docker compose ps` and the container log (for ASE 16.0 that
includes the ASE error log). To reproduce a job locally:

```sh
export ASE_IMAGE=mirror.gcr.io/blieusong/ase-server:latest ASE157_IMAGE=mirror.gcr.io/datagrip/sybase:15.7
docker compose -f docker/docker-compose.yml up -d --wait                       # ASE 16.0
ASE_HOST=127.0.0.1 npm run test:integration
docker compose -f docker/docker-compose.yml --profile ase157 up -d --wait ase157   # ASE 15.7 + TLS
ASE_HOST=127.0.0.1 ASE_PORT=5015 ASE_SA_PASSWORD=password ASE_TLS_PORT=5443 npm run test:integration
```

Never publish or re-host the ASE images: they contain SAP binaries. Only
pull them.

## Debugging tips

- `tools/capture-sql.sh "<sql>"` shows exactly what jConnect sends and gets
  back for a statement. Add `-m psql -p 'int:1;;string:x'` for parameters
  and `-j` for jConnect's decoded values as JSON.
- Our driver records its own traffic, no proxy needed: pass
  `debug: captureTraffic('/tmp/x.jsonl').hook()` (from `src/debug.ts`,
  `sybase-ase-node/debug` once published) to `connect()`, and `await
  capture.close()` at the end. Or log the events: `debug: (e) => e.kind ===
  'token' && console.dir(e.token)` prints every token as it is decoded.
- `node tools/capture-proxy.mjs --listen 5001 --target 127.0.0.1:5000 --out /tmp/x.jsonl`,
  then point any client (including our driver) at port 5001. Read the
  result with `node tools/capture-dump.mjs /tmp/x.jsonl [--grep <sql>] [--hex]`.
- `node tools/capture-to-pcap.mjs /tmp/x.jsonl /tmp/x.pcap && tshark -r /tmp/x.pcap -d tcp.port==5000,tds -O tds`:
  Wireshark's TDS dissector understands TDS 5.0 login, capabilities, most
  tokens and the PARAMFMT/PARAMS of the password-encryption exchange. It's an
  independent second opinion on any bytes we produce. Its decoding of the
  login byte-order fields is unreliable (it reports lint4 = 3 where the byte
  is 1), so trust `docs/protocol/01` there.
- `tools/tdsprobe/` sends hand-made token streams, for experiments the
  driver can't express.
- A client charset that worked before is refused with EED 2420 ("Unicode
  conversion cache is full"), and `conn.charset` is the server's: the
  server has loaded too many Unilib conversion tables since it started
  (about three multi-byte ones, 02 §5.1). Restart it: `docker restart
  sybase-ase-node-ase` (or `-ase157`). CI's servers start fresh.
- isql: `tools/ase.sh isql -q "<sql>"`, or `tools/ase.sh shell` for a shell
  in the container.
