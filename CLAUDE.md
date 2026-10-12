# sybase-ase-node: notes for agents

Pure TypeScript driver for SAP/Sybase ASE, speaking TDS 5.0 directly. No
native addons, no Java, no ODBC at runtime.

**Start here:** read [`docs/PLAN.md`](docs/PLAN.md) and pick the first
milestone that isn't done. Then read [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
and the protocol docs that milestone lists. Don't start coding a milestone
without reading its protocol docs: most bugs in this project will be
"misremembered a byte layout".

## Map

| Path | What |
|---|---|
| `docs/PLAN.md` | milestones, tasks, acceptance criteria, status. **Update it as you go.** |
| `docs/ARCHITECTURE.md` | layering, design decisions, public API sketch |
| `docs/TESTING.md` | test layers, fixtures, server matrix, debugging tips |
| `docs/protocol/*.md` | implementer-ready TDS 5.0 reference (packets/login, datatypes, tokens/commands) |
| `docs/research/*.md` | due-diligence notes: what SAP's clients send, ecosystem/API/toolchain research |
| `spike/` | throwaway proof-of-concept from due diligence (known-good login + select). Not shipped. |
| `tools/` | capture proxy, pcap converter, JDBC scenario harness, reference-capture script |
| `test/fixtures/captures/` | golden wire captures from isql / jConnect / jTDS |
| `docker/` | compose file + init SQL for the test server |

## Test server

```sh
# Docker daemon not running (cloud sandbox)? Start it: `dockerd > /tmp/dockerd.log 2>&1 &`
docker compose -f docker/docker-compose.yml up -d --wait
# Docker Hub 429? ASE_IMAGE=mirror.gcr.io/blieusong/ase-server:latest docker compose ...
```

ASE 16.0 SP03 on `localhost:5000`, server name `DB_TEST`, charset iso_1, 2k
pages. Logins: `sa`/`sybase`, and `ase_test`/`ase_test_pw1` (owner of
database `ase_node_test`). isql inside the container:
`docker exec -it sybase-ase-node-ase bash -lc '. /opt/sap/SYBASE.sh; isql -Usa -Psybase -SDB_TEST'`.

## Ground truth, in priority order

1. **What the live server does.** Write a test and look.
2. **What SAP's own clients send** (`test/fixtures/captures/`, regenerate with
   `tools/capture-reference.sh`). If you're unsure how to encode something,
   capture jConnect doing it.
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

- TypeScript strict, ESM source. Toolchain and commands are listed in
  `docs/PLAN.md` M0 (and `package.json` once it exists).
- Protocol/type code is sans-I/O: no sockets, timers or promises under
  `src/protocol`, `src/types`, `src/charset`, `src/sql`.
- Every parser test also runs over every chunk boundary
  (`test/helpers/chunked.ts`).
- Integration tests skip when `ASE_HOST` is unset. Unit tests never need a
  server.
- Keep runtime dependencies at zero unless the plan says otherwise.

## Git

- Commit author is Matthew Rathbone <matthew@beekeeperstudio.io> (already the
  repo-local git config). Don't add Co-Authored-By trailers.
- Small commits with descriptive messages. Update `docs/PLAN.md` status in the
  same commit as the work.
- PR titles around 80 chars; descriptions are a few short bullets.
