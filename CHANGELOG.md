# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
will follow [Semantic Versioning](https://semver.org/) from its first
release. Until 1.0.0 the API may change in any minor version.

## [Unreleased]

Nothing is published to npm yet. What the first release will hold:

### Added

- `connect()`: TDS 5.0 login with the password RSA-encrypted by default
  (`passwordEncryption`), `database`, `appName`, client `charset`, packet
  size, connect timeout and `AbortSignal`, TCP keepalive, a `socket` hook
  for tunnels, and a session setup (`textSize`, `quoted_identifier`,
  chained mode, `ansinull`, isolation level, `init` SQL).
- `padFixedLength`: nullable `char(n)` and `binary(n)` values padded to
  their length, as jConnect gives them.
- `conn.query()`: language batches with every result set, row count and
  message, rows as objects or arrays, and `errors: 'report'` to keep
  going past a server error.
- Parameters: `?` and `:name` placeholders and the `sql` tag, types chosen
  from the values or given with `sql.Int`, `sql.Decimal(p, s)`..., and
  strings and buffers of any size.
- Every ASE datatype decodes, exactly by default; the `types` option
  trades that for `number`s and `Date`s.
- `conn.execute()`: streaming with backpressure, events or `rows()`, and
  early exit that cancels on the server.
- Cancel and timeouts: `AbortSignal`, `timeoutMs`, `requestTimeoutMs`,
  `cancel()`, `ping()`; the connection stays usable.
- `conn.callProcedure()`: stored procedures over RPC, with output
  parameters and the return status.
- `conn.executeMany()` and `pool.executeMany()`: one `insert`, `update` or
  `delete` for many rows of values in one round trip, with per-row counts
  and errors.
- `conn.prepare()`: prepared statements (TDS dynamic SQL), executed with
  `query()` or `execute()` and deallocated on `close()`.
- COMPUTE rows as result sets of their own, marked with `compute`.
- Character sets: `utf8` by default, ASE's own single-byte charsets built
  in, multi-byte ones through `iconv-lite` or a `codec`.
- TLS for a server's SSL port (`tls`).
- Transactions: `transaction()` with savepoints for nesting,
  `beginTransaction()`, `commit()`, `rollback()`, `savepoint()`,
  isolation levels and `inTransaction`.
- `createPool()`: a connection pool with `acquire()`, `withConnection()`,
  `transaction()`, idle and lifetime limits, validation and reset on
  release.
- Debugging: the `debug` hook, `captureTraffic()` from
  `sybase-ase-node/debug`, and a diagnostics_channel tracing channel.
- Errors: `AseError` with a stable `code`, and `ServerError` with the
  server's fields, every message and the partial results.
- Docs: README guide, API reference (TypeDoc) and runnable examples.

[Unreleased]: https://github.com/rathboma/sybase-ase-node/commits/main
