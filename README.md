# sybase-ase-node

A pure TypeScript driver for **SAP (Sybase) Adaptive Server Enterprise**. It
speaks the TDS 5.0 wire protocol directly, with no native addons, no Java
bridge and no ODBC/FreeTDS.

> **Status: pre-alpha, planning stage.** Nothing is published yet. See
> [`docs/PLAN.md`](docs/PLAN.md) for the milestones.

## Why

Today Node can only reach ASE through a JVM running SAP's jConnect, native
FreeTDS bindings, or ODBC. Those are awkward to install (especially in
Electron apps like [Beekeeper Studio](https://www.beekeeperstudio.io)) and
hard to debug. A protocol-level TypeScript driver installs anywhere Node
runs.

## Docs

- [Plan and milestones](docs/PLAN.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Testing strategy](docs/TESTING.md)
- Protocol reference: [`docs/protocol/`](docs/protocol/)
- Research: [what SAP's clients send on the wire](docs/research/reference-clients.md),
  [ecosystem, API and toolchain](docs/research/ecosystem.md)

## Development

```sh
docker compose -f docker/docker-compose.yml up -d --wait   # ASE 16.0 on localhost:5000
```

Contributors (human or AI) should start with [`CLAUDE.md`](CLAUDE.md).
