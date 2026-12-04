# sybase-ase-node: notes for agents

Pure TypeScript driver for SAP/Sybase ASE, speaking TDS 5.0 directly. No
native addons, no Java, no ODBC at runtime.

**Start here:** the work is broken into GitHub issues on
`rathboma/sybase-ase-node`: one tracking issue per milestone (M0-M10) with a
sub-issue per PR-sized task. Pick the lowest-numbered open issue whose
"Blocked by" issues are closed (the table in [`docs/PLAN.md`](docs/PLAN.md)
maps milestones to issues). Read the issue, its milestone in
`docs/PLAN.md`, [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and the
protocol doc sections the issue lists. Don't start coding without reading
them: most bugs in this project will be "misremembered a byte layout".
Close the issue from the PR (`Closes #N`).

## Map

| Path | What |
|---|---|
| `docs/PLAN.md` | milestones, tasks, acceptance criteria, status. **Update it as you go.** |
| `docs/ARCHITECTURE.md` | layering, design decisions, public API sketch |
| `docs/TESTING.md` | test layers, fixtures, server matrix, debugging tips |
| `examples/` | runnable scripts the README lists; `test/integration/examples.test.ts` runs them. Keep them working when the API changes |
| `typedoc.json`, `tools/typedoc/` | the API reference (`npm run docs:api`, warnings fail it); TypeDoc lives in its own package because it doesn't support TypeScript 7 |
| `docs/benchmarks.md`, `bench/` | row-decoding benchmarks vs jConnect (`npm run bench`); re-run `parser` when touching the hot path |
| `docs/protocol/*.md` | implementer-ready TDS 5.0 reference (packets/login, datatypes, tokens/commands) |
| `docs/research/*.md` | due-diligence notes: what SAP's clients send, ecosystem/API/toolchain research |
| `tools/` | dev server, capture and protocol-inspection tools (see "Tools" below) |
| `test/fixtures/captures/` | golden wire captures from isql / jConnect / jTDS and the due-diligence spike (+ README with provenance) |
| `docker/` | compose file + init SQL for the test servers |

## Test servers

```sh
tools/dev-setup.sh            # fresh machine: starts dockerd, the ASE server, fetches jTDS
tools/ase.sh up | down | status | logs | shell
tools/ase.sh isql -q "select @@version"                      # as sa
tools/ase.sh isql -Uase_test -Pase_test_pw1 -q "select db_name()"
```

- **Primary:** ASE 16.0 SP03 on `localhost:5000`, server `DB_TEST`, server
  charset iso_1, 2k pages. Logins `sa`/`sybase` and `ase_test`/`ase_test_pw1`
  (owner of database `ase_node_test`). Boots in about 10 s.
- **Optional:** ASE 15.7 ESD#1 with a **utf8** server charset on
  `localhost:5015` (`tools/dev-setup.sh --ase157`, or compose profile
  `ase157`). Logins `sa`/`password` and `ase_test`/`ase_test_pw1` (database
  `ase_node_test`).
- **TLS:** the same 15.7 container also serves native SSL on `localhost:5443`
  (TLS 1.0 only; compose profile `tls` starts it too). Validate against
  `docker/tls/ca.crt`; TLS tests run when `ASE_TLS_PORT=5443`. The 16.0 SP03
  image can't do SSL (Express Edition license). What ASE does over TLS, and
  what Node needs for it: `docs/protocol/01` §8.
- Docker Hub rate limits (429) are handled: `tools/ase.sh up` falls back to
  `mirror.gcr.io`. The daemon isn't running in a fresh cloud sandbox;
  `tools/ase.sh up` starts it.

## Tools

| Tool | Use it to |
|---|---|
| `tools/capture-sql.sh [-c jconnect\|jtds\|isql] [-m sql\|psql\|call] [-p PARAMS] [-j] "<sql>"` | **See how SAP's driver encodes something before you implement it.** Runs one statement through jConnect (default), jTDS or isql behind the capture proxy and prints the token outline. `-j` prints jConnect's decoded results as JSON (an oracle for our decoder). |
| `tools/capture-dump.mjs <capture.jsonl> [--grep SQL] [--hex] [--conn N]` | Read any capture: messages reassembled to EOM, token outline (EED text, ENVCHANGE, DONE bits, SQL text, RPC names...), optional hex. Handles big-endian (jConnect) sessions. |
| `tools/capture-proxy.mjs --listen P --target host:port --out f.jsonl` | Record any client's traffic, including our driver's, as JSONL. |
| `tools/capture-to-pcap.mjs f.jsonl f.pcap`, then `tshark -r f.pcap -d tcp.port==5000,tds -O tds` | Independent decode by Wireshark's TDS dissector (`tools/dev-setup.sh --tshark` installs it). |
| `tools/capture-reference.sh [client] [scenario...]` | Regenerate the golden fixtures in `test/fixtures/captures/`. |
| `tools/jdbc-capture/Scenarios.java` | The JDBC scenarios behind the two scripts above (Java 17+). |
| `tools/tdsprobe/` | Python raw-TDS workbench: hand-craft request tokens and capability bits for VERIFY LIVE experiments the driver can't express yet. |
| `tools/tdsprobe/charset_tables.py <charset>...`, `tools/gen-charset-tables.mjs` | Record what ASE makes of every byte of single-byte client charsets (against the utf8 15.7 server, `test/fixtures/charsets/`), and generate the driver's built-in tables from it. |
| `RUN_DIFFERENTIAL=1 npm run test:differential` | **Compare the driver's decoded values with jConnect's** over the corpus in `test/differential/corpus.ts`. Add a case when you touch a decoder; a difference the normalisation table (`normalise.ts`) doesn't explain is a bug. Needs Java 17+ and jConnect (below). |
| `connect({ ..., debug })` and `captureTraffic()` from `sybase-ase-node/debug` (`src/debug.ts`) | **Record our own driver's traffic** as a capture file (capture-proxy's JSONL) for `capture-dump.mjs`, or watch each packet, token and state change as it happens. See ARCHITECTURE "Public API". |

jConnect isn't on Maven Central. The scripts extract it from the
`datagrip/sybase:16.0` image on first use (a 3.3 GB pull) into the
git-ignored `.cache/jars/`, or use `JCONNECT_JAR=/path/to/jconn4.jar`.

## Ground truth, in priority order

1. **What the live server does.** Write a test and look.
2. **What SAP's own clients send** (`test/fixtures/captures/`). If you're
   unsure how to encode something, capture jConnect doing it with
   `tools/capture-sql.sh`.
3. `docs/protocol/*.md`. If you find an error there, fix the doc in the same
   change. Items marked **VERIFY LIVE** are unconfirmed: confirm them and
   remove the marker.
4. Reference implementations (clone into a scratch dir, read-only):
   `SAP/go-dblib` (Apache-2.0, most authoritative), `DataAction/AdoNetCore.AseClient`
   (Apache-2.0), `thda/tds` (BSD-3), FreeTDS (GPL/LGPL).

## Clean-room rules (non-negotiable)

- Never copy code from GPL/LGPL sources (FreeTDS, jTDS, Wireshark). Read them
  for facts only and write your own implementation.
- Apache/BSD sources (go-dblib, AdoNetCore, thda/tds) may inform structure.
  If you port a non-trivial piece of logic, add an attribution comment and
  update `NOTICE`.
- Don't decompile jConnect or other SAP binaries. Observe them on the wire
  instead (that's what the capture tools are for).
- Don't commit SAP binaries (jars live in the git-ignored `.cache/`) or the
  unofficial TDS spec PDF.

## Conventions

- TypeScript strict, ESM source. Commands are the `package.json` scripts
  (listed in `README.md` "Development"); toolchain choices are in
  `docs/PLAN.md` M0 and D10.
- Relative imports carry the `.ts` extension (`./bytes/byte-reader.ts`);
  Biome enforces it, and it lets Node run any source file directly.
- Protocol/type code is sans-I/O: no sockets, timers or promises under
  `src/protocol`, `src/types`, `src/charset`, `src/sql`.
- Every parser test also runs over every chunk boundary
  (`test/helpers/chunked.ts`).
- Integration tests skip when `ASE_HOST` is unset. Unit tests never need a
  server.
- Keep runtime dependencies at zero unless the plan says otherwise.

## Review when a feature is finished

When a feature is done (tests and docs green), start a fresh agent with no
implementation context and have it do a thorough code review before the
work is called finished.

- Its main goal is **bad architecture and real bugs**: anything that would
  hurt a user, such as wrong or lossy values, a desynced token stream, a hang,
  a lost error, a connection left in a bad state, or a design that later
  milestones will have to fight. Style nits come last.
- Brief it with the diff (`git diff origin/main...HEAD`), the issue and the
  docs to judge it against (`docs/protocol/`, ARCHITECTURE, PLAN), not with
  your own conclusions. Let it run the tests and the live servers.
- Treat its findings as claims: reproduce each one (a test, or the live
  server) before fixing it. Fix what's real; say in the PR what you left and
  why.

## Git

- Commit author is Matthew Rathbone <matthew@beekeeperstudio.io> (already the
  repo-local git config). Don't add Co-Authored-By trailers.
- Small commits with descriptive messages. Update `docs/PLAN.md` status in the
  same commit as the work.
- PR titles around 80 chars; descriptions are a few short bullets.
