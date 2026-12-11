# Developing sybase-ase-node

This is for people working on the driver itself. If you just want to use it,
the [README](../README.md) is what you need.

Contributors (human or AI) should also read [`CLAUDE.md`](../CLAUDE.md): it
has the ground rules, the test servers and the tools.

## Setup

You need Node 22.18 or later for the dev tooling (the published package
supports Node 22.12+).

```sh
npm ci
npm run build              # tsdown: dual ESM + CJS with .d.mts/.d.cts in dist/
npm run lint               # Biome lint + format check (npm run format to fix)
npm run typecheck          # TypeScript 7, no emit
npm test                   # unit tests (Vitest), no server needed
npm run check:package      # build, publint, arethetypeswrong, then pack, install and load it
npm run docs:api           # the API reference, into api-docs/ (warnings fail it)
```

`npm test` includes a few thousand fuzz cases from a fixed seed. To run them
at length from a new seed: `FUZZ_RUNS=2000 npm run test:fuzz` (about five
minutes). See [`TESTING.md`](TESTING.md) §1.

## Integration tests

Integration tests, the examples among them, need a live ASE. They skip when
`ASE_HOST` is unset.

```sh
tools/ase.sh up            # ASE 16.0 on localhost:5000 (tools/dev-setup.sh on a fresh machine)
ASE_HOST=127.0.0.1 npm run test:integration
```

The examples in [`examples/`](../examples) import the package by name, so
build it first (`npm run build`). They default to the docker server.

## Benchmarks

Benchmarks read a million rows through the parser alone, the whole driver
and, with a server, live and through jConnect.
[`benchmarks.md`](benchmarks.md) has the results.

```sh
npm run bench
```

## Differential tests

Differential tests compare the driver's values with SAP's jConnect over a
corpus of queries. They need Java 17+. See [`TESTING.md`](TESTING.md) §4.

```sh
tools/dev-setup.sh --jconnect                  # extracts jConnect once (a 3.3 GB pull)
RUN_DIFFERENTIAL=1 npm run test:differential
```

## Releases

Run the tests, then `bin/make-release.sh` on an up-to-date `main`. It
suggests the next version, bumps `package.json`, and pushes the commit and
its `vX.Y.Z` tag.

[`release.yml`](../.github/workflows/release.yml) then checks the tag matches
`package.json`, builds and checks the package, and publishes to npm (`next`
for a prerelease such as `1.3.0-beta.1`, otherwise `latest`).

## Design docs

- [Plan and milestones](PLAN.md)
- [Architecture](ARCHITECTURE.md)
- [Testing strategy](TESTING.md)
- [Protocol reference](protocol/): TDS 5.0 packets and login, datatypes,
  commands and tokens
- Research: [what SAP's clients send on the wire](research/reference-clients.md),
  [ecosystem, API and toolchain](research/ecosystem.md)
