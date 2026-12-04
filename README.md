# sybase-ase-node

[![CI](https://github.com/rathboma/sybase-ase-node/actions/workflows/ci.yml/badge.svg)](https://github.com/rathboma/sybase-ase-node/actions/workflows/ci.yml)

A pure TypeScript driver for **SAP (Sybase) Adaptive Server Enterprise**. It
speaks the TDS 5.0 wire protocol directly, with no native addons, no Java
bridge and no ODBC/FreeTDS.

> **Status: pre-alpha.** `connect()` logs in (the password RSA-encrypted
> by default) and sets the session up, `conn.query(sql, params)` runs a
> batch with its parameters and returns its result sets, row counts and
> messages, `conn.execute(sql, params)` streams them with backpressure,
> `conn.callProcedure(name, params)` calls a stored procedure and returns
> its output parameters and return status too, `conn.executeMany(sql,
> rows)` runs one insert or update for many rows in one round trip, and
> `close()` logs out.
> Any request can be cancelled or timed out, leaving the connection
> usable. `conn.transaction(fn)` runs a transaction, and `createPool()`
> shares connections. `tls` connects to a server's SSL port. A `debug`
> hook and diagnostics_channel tracing show what goes on.
> `conn.prepare(sql)` prepares a statement on the server for repeated
> execution. Nothing is published yet. See
> [`docs/PLAN.md`](docs/PLAN.md) for the milestones.

## Why

Today Node can only reach ASE through a JVM running SAP's jConnect, native
FreeTDS bindings, or ODBC. Those are awkward to install (especially in
Electron apps like [Beekeeper Studio](https://www.beekeeperstudio.io)) and
hard to debug. A protocol-level TypeScript driver installs anywhere Node
runs.

## Parameters

Values go apart from the SQL text, so they never become SQL: `?`
placeholders take an array, `:name` placeholders an object, and the `sql`
tag writes both in one piece. Placeholders inside string literals, quoted
identifiers and comments are left alone.

```ts
import { connect, sql } from 'sybase-ase-node';

await conn.query('select * from users where id = ? and status = ?', [42, 'active']);
await conn.query('update users set name = :name where id = :id', { id: 42, name: "O'Brien" });
await conn.query(sql`select * from orders where total > ${{ type: sql.Decimal(10, 2), value: '99.95' }}`);
```

The driver picks each value's type: a number as `int` or `float`, a
`bigint` as `bigint`, a string as `varchar` (as `univarchar` when the
server's charset can't hold it), a `Buffer` as `varbinary`, a `Date` as
`bigdatetime`, a boolean as `bit`; strings and buffers of any size go
whole. Give a type with `{ type, value }`, the type being one of `sql.Int`,
`sql.VarChar(20)`, `sql.Decimal(10, 2)`... or an ASE type name. A value
that can't be sent is an `EPARAM` error, before anything is sent.

## Many rows at once

`executeMany()` runs one `insert`, `update` or `delete` once per row of
values, sending the rows together (batched parameters, a request per packet):
many times faster than a loop of `query()`, above all inside a
transaction ([`docs/benchmarks.md`](docs/benchmarks.md#inserts)).

```ts
const result = await conn.executeMany('insert into people (id, name) values (?, ?)', [
  [1, 'Ann'],
  [2, 'Bob'],
  [3, null],
]);
result.rowCounts;   // [1, 1, 1]: rows changed, by row
```

Each row's statement runs and commits on its own, as separate `query()`
calls would. A row that breaks a constraint (a duplicate key, say) fails
alone; an error that aborts the batch (a conversion error) stops it at that
row. Either way the call rejects with a `ServerError` whose `row` is the
failed row's index and whose `partial` has the counts; `{ errors: 'report'
}` resolves instead, with the failures in `rowErrors`. Wrap the call in
`conn.transaction()` for all or nothing. One type describes a parameter in
every row: integers, untyped numbers, and strings of different sizes are
widened, but other mixes (a number and a string, numerics of two scales)
need one type in every row (`{ type, value }`).

On ASE 15.7 (ESD#1 at least) an error that aborts the batch, in the first
row of one of its requests, makes the server end the session: a server bug
that SAP's jConnect hits too.

## Streaming

`execute()` takes what `query()` takes and returns the results as they
arrive, so a result of any size reads in bounded memory: iterate its
events, or just `rows()`. While more than `highWaterMark` events (default
1000) wait to be read, the driver stops reading from the server.

```ts
for await (const event of conn.execute('select * from big_table', [], { rowMode: 'array' })) {
  if (event.kind === 'columns') header(event.columns);
  else if (event.kind === 'row') write(event.row);
}

for await (const row of conn.execute('select * from big_table').rows()) write(row);
```

Read an execution to its end or leave the loop (`break` cancels it on the
server, and so does `await using` at the end of its scope): one left unread
holds the connection. Don't run another query on the same connection inside the
loop: it waits for the loop, which waits for it. A server error comes as a `message`
event, and the loop throws a `ServerError` after the last event. Pass
`errors: 'report'` to `execute()` or `query()` to keep going instead,
every result set around a failing statement kept and the error among the
messages, the way a script runner shows them.

## Cancel and timeouts

Any request can be stopped: with an `AbortSignal`, a timeout, the
execution's `cancel()`, or `conn.cancel()` for whatever is in flight. The
server is told to stop (a TDS attention), and the request fails with
`ECANCEL` or `ETIMEOUT` once it has, so the connection is ready for the
next request by then.

```ts
const controller = new AbortController();
const report = conn.query('select ... from big_report', [], { signal: controller.signal });
stopButton.onclick = () => controller.abort();     // report rejects with ECANCEL

await conn.query('exec nightly_rollup', [], { timeoutMs: 30_000 });   // ETIMEOUT after 30 s

const conn2 = await connect({ ...options, requestTimeoutMs: 60_000 }); // a default for every request
await conn.ping();                                 // is the server still there?
```

There is no request timeout by default: a report may run as long as it
needs. `timeoutMs` counts from when the request is sent, not while it
waits behind others; `AbortSignal.timeout(ms)` bounds the whole wait. A
cancel doesn't undo the statements that had finished, but stopping one
that changes data can make ASE roll back the whole transaction (the
error's message then says so), so check `conn.inTransaction` after a
cancel. If the server doesn't acknowledge a cancel
within `cancelTimeoutMs` (5 s), the connection is closed and the request
fails with `ECANCEL_TIMEOUT`. TCP keepalive is on (`keepAlive`), so a
connection whose server has silently gone closes instead of hanging.

## Stored procedures

`callProcedure()` calls a procedure by name (as an RPC, so its parameters
are never SQL either): an array for positional parameters, an object for
named ones. `sql.Output(type)` marks an output parameter (`sql.Output(type,
value)` passes a value in too); its value comes back in `outputParams`,
keyed as the parameters were given.

```ts
const result = await conn.callProcedure('order_total', {
  order_id: 42,
  total: sql.Output(sql.Decimal(10, 2)),
});
result.returnStatus;          // the procedure's `return` value
result.outputParams.total;    // '199.90'
result.resultSets;            // what it selected, as for query()

await conn.callProcedure('sp_help', ['users']);
```

An output parameter is as long as the server returns unless its type gives
a length. A `numeric` or `decimal` parameter, input or output, needs the
procedure's precision and scale (ASE 16.0 misreads a named one of another
size). Leave a named parameter out, or `undefined`, for its default. An
error inside the procedure rejects with a `ServerError` naming the
procedure and line, once the whole response is in.

## Prepared statements

`prepare()` compiles a statement on the server once (ASE makes it a
temporary procedure), then each execution sends only its values: for a
statement run many times, such as an insert in a loop.

```ts
await using insert = await conn.prepare('insert orders (customer, total) values (?, ?)');
for (const order of orders) {
  await insert.query([order.customer, { type: sql.Decimal(10, 2), value: order.total }]);
}
// close()d at the end of the scope: the statement is deallocated

const byId = await conn.prepare('select * from orders where id = :id');
const { rows } = await byId.query({ id: 42 });
```

Placeholders are `?` or `:name`, but ASE takes them only where it can tell
their type: in a WHERE clause, an UPDATE's SET and an INSERT's VALUES.
Anywhere else (`select ? as a`) the prepare is refused (error 7332) and
rejects with that `ServerError`; use `query()`, whose parameters go
anywhere. The tables a statement names, temp tables too, must exist when
it is prepared. `ps.parameters` has the type the server inferred for each
placeholder and `ps.columns` the result set it describes; `ps.execute()`
streams as `conn.execute()` does. A statement belongs to its connection:
it is deallocated by `close()`, when the connection closes, and when a
pooled connection is released.

## Transactions

`transaction(fn)` begins a transaction, runs `fn` with a connection for
it, and commits when `fn` resolves or rolls back when it throws (and
rethrows). `tx.transaction()` nests with a savepoint, so a failure
undoes only its own part.

```ts
import { IsolationLevel } from 'sybase-ase-node';

const orderId = await conn.transaction(async (tx) => {
  await tx.query('insert orders (customer) values (?)', [42]);
  const { rows } = await tx.query('select @@identity as id');
  await tx.query('insert order_lines (order_id, sku) values (?, ?)', [rows[0].id, 'A-1']);
  return rows[0].id;
}, { isolationLevel: IsolationLevel.SERIALIZABLE });   // optional, 0-3
```

Make the transaction's requests through `tx`, and await them; return to
commit and throw to roll back (`tx.commit()` is refused). When the server
rolls a transaction back by itself (a deadlock, an error that aborts the
batch), ASE runs what follows outside any transaction, each statement
committing on its own. `tx` refuses those requests with `ETRANSACTION`
instead, and `transaction()` rejects rather than pretend it committed. It also refuses
to start while another `transaction()` runs on the connection, or while a
transaction is already open (in chained mode, after a statement that
opened one): it won't commit work it didn't begin.

`beginTransaction()`, `commit()`, `rollback()` and `savepoint(name)` /
`rollback({ savepoint })` do the same by hand, as ASE's `begin tran`,
`commit tran`, `rollback tran` and `save tran`, nesting as ASE nests. A
transaction's own isolation level lasts until it ends; then the session's
(`session.isolationLevel`, default 1) is back. `conn.inTransaction` says
whether one is open, as the server reports after every statement: still
`true` after an error that aborts only its statement (a duplicate key),
`false` once the server has rolled the transaction back.
`session: { chained: true }` turns on chained mode, the JDBC "autocommit
off": statements open a transaction by themselves (on ASE 15.7 any
`select` does), and `commit()` or `rollback()` ends it.

## Pool

`createPool()` takes the connect options plus its own, and opens
connections as requests need them, up to `max`. `pool.query()`,
`pool.execute()`, `pool.callProcedure()` and `pool.executeMany()` take a connection for one
request; `acquire()` or `withConnection()` keeps one for longer (a GUI's
editor tab, an export), and `pool.transaction()` for a transaction.

```ts
import { createPool } from 'sybase-ase-node';

const pool = createPool({ host, user, password, database, max: 10, idleTimeoutMs: 30_000 });
const { rows } = await pool.query('select * from users where id = ?', [42]);

await using conn = await pool.acquire();      // given back at the end of the scope
for await (const row of conn.execute('select * from big_table').rows()) write(row);

await pool.end();                             // waits for the work in flight, closes everything
```

A connection given back is reset before it is handed out again: a
transaction left open is rolled back and a `use` undone (`onRelease`;
pass a function to reset more), and the handle given out stops working,
so a stale reference can't reach the next holder. TDS 5.0 has no way to
reset a whole session, so temp tables and `set` options a request changed
stay with the connection. In chained mode, work not committed before the
connection goes back is rolled back. Callers wait in order, for at most `acquireTimeoutMs` (30 s,
then `EPOOL_TIMEOUT`). Idle connections beyond `min` close after
`idleTimeoutMs`; `maxLifetimeMs` retires old ones; `validate: 'onAcquire'`
pings an idle connection before handing it out.

## COMPUTE rows

A `select` with a `compute` clause returns its totals as result sets of
their own, in the order the server sends them, as jConnect does: the rows
of a group, a result set holding its totals, the next group's rows, and
so on. A totals result set has `compute` set, its columns named as the
clause wrote them:

```ts
const r = await conn.query('select type, price from titles order by type compute sum(price) by type');
for (const set of r.resultSets) {
  if (set.compute) console.log('subtotal by', set.compute.by, set.rows[0]); // { 'sum(price)': '...' }
  else console.log(set.rows);
}
```

`result.rows` still holds every row of the first select, its groups
together. `execute()` gives each result set a `columns` event with the
same `compute`.

## Values

Values come back exact by default: `bigint` for 64-bit integers, strings
for `numeric`, `decimal` and money (`'-123.4500'`), and strings of the
server's wall-clock time for the date and time types
(`'2026-10-12 13:14:15.996'`, `'13:14:15.123456'` for a `bigtime`), with
no time zone applied. The `types` option trades that for convenience, on
the connection or per query:

```ts
const conn = await connect({ host, user, password, types: { dateTime: 'date' } });
await conn.query('select getdate()', [], { types: { bigint: 'string', decimal: 'number' } });
```

`bigint: 'bigint' | 'string' | 'number'`, `decimal: 'string' | 'number'`,
`dateTime: 'string' | 'date'`, and with `'date'`, `timeZone: 'utc' |
'local'`: whether the `Date`'s UTC fields (the default) or its local ones
hold the server's time.

## Character sets

The driver asks for the `utf8` client charset, and ASE converts to it from
whatever charset the server stores text in, so every character arrives as
it is and nothing more is needed. `conn.charset` says what the session
uses. Characters the server's charset can't hold reach it intact only in
`unichar`, `univarchar` and `unitext` columns.

The `charset` option asks for another (`iso_1`, `cp850`, `sjis`...), for
a server that won't convert. A server that refuses it falls back to its
own charset. The single-byte charsets are built in, with ASE's own tables
(recorded from the server), so text reads and writes exactly as the
server converts it. The multi-byte ones need the optional
[`iconv-lite`](https://www.npmjs.com/package/iconv-lite) package
(`npm install iconv-lite`), or a `codec`, which also lets you read text
another way:

```ts
import iconv from 'iconv-lite';
import { connect, iconvLiteCodecs } from 'sybase-ase-node';

// A bundled app, where the driver can't load iconv-lite itself:
await connect({ host, user, password, charset: 'sjis', codec: iconvLiteCodecs(iconv) });

// An iso_1 server whose applications stored Windows-1252 text:
const cp1252 = { encode: (s) => iconv.encode(s, 'cp1252'), decode: (b) => iconv.decode(b, 'cp1252') };
await connect({ host, user, password, charset: 'iso_1', codec: (cs) => (cs === 'iso_1' ? cp1252 : undefined) });
```

Without a codec for the charset, `connect()` rejects with `ECHARSET` before
anything is sent. A query with text the session charset can't hold, as
ASE converts it, rejects with `ECHARSET` too, before it is sent.

## TLS

ASE's SSL ports speak TLS from the first byte, so TLS is an option, set for
the port you connect to. `tls: true` uses Node's defaults; otherwise pass
options for `tls.connect`:

```ts
import { readFileSync } from 'node:fs';

await connect({ host, port: 5443, user, password, tls: { ca: readFileSync('ca.pem') } });

// ASE certificates carry the server name as their CN. When the
// certificate doesn't also name the host you dial, check that name:
await connect({ host: '10.0.0.5', port: 5443, user, password, tls: { ca, servername: 'DB_TEST' } });

// ASE 15.7 and 16.0 SP02 speak only TLS 1.0, which Node refuses by default:
await connect({ host, port: 5443, user, password,
  tls: { ca, minVersion: 'TLSv1', ciphers: 'DEFAULT@SECLEVEL=0' } });
```

A failed handshake rejects with `ETLS`, saying what to try, and so does a
TLS port reached without `tls`, and so do options OpenSSL can't use (a
wrong key passphrase), before anything is sent. The driver makes the TLS
context itself, adding an option ASE needs, so `tls.secureContext` isn't
taken. TLS runs over the `socket` hook's stream when there is one (an SSH
tunnel, say): a `net.Socket` gets Nagle turned off, and for another stream
turn it off on the socket underneath. The password is still encrypted, and
the `debug` hook sees the TDS packets inside TLS.

## Debugging

The `debug` option hears every packet, token and state change. To record a
session as a capture file the repository's tools read:

```ts
import { connect } from 'sybase-ase-node';
import { captureTraffic } from 'sybase-ase-node/debug';

const capture = captureTraffic('session.jsonl');
const conn = await connect({ host, user, password, debug: capture.hook() });
await conn.query('select 1');
await conn.close();
await capture.close();
```

Then `node tools/capture-dump.mjs session.jsonl` outlines it, message by
message. The recording includes the login, so keep it private. APM tools
can subscribe to the `sybase-ase-node:query` diagnostics_channel tracing
channel, which traces every `conn.query()`.

## Docs

- [Plan and milestones](docs/PLAN.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Testing strategy](docs/TESTING.md)
- Protocol reference: [`docs/protocol/`](docs/protocol/)
- Research: [what SAP's clients send on the wire](docs/research/reference-clients.md),
  [ecosystem, API and toolchain](docs/research/ecosystem.md)

## Development

Needs Node 22.18 or later for the dev tooling (the published package
supports Node 22.12+).

```sh
npm ci
npm run build              # tsdown: dual ESM + CJS with .d.mts/.d.cts in dist/
npm run lint               # Biome lint + format check (npm run format to fix)
npm run typecheck          # TypeScript 7, no emit
npm test                   # unit tests (Vitest), no server needed
npm run check:package      # build, then publint and arethetypeswrong
```

`npm test` includes a few thousand fuzz cases from a fixed seed; run them at
length, from a new seed, with `FUZZ_RUNS=2000 npm run test:fuzz` (some five minutes)
([`docs/TESTING.md`](docs/TESTING.md) §1).

Integration tests need a live ASE. They skip when `ASE_HOST` is unset:

```sh
tools/ase.sh up            # ASE 16.0 on localhost:5000 (tools/dev-setup.sh on a fresh machine)
ASE_HOST=127.0.0.1 npm run test:integration
```

Benchmarks read a million rows through the parser alone, the whole driver
and, with a server, live and through jConnect
([`docs/benchmarks.md`](docs/benchmarks.md) has the results):

```sh
npm run bench
```

Differential tests compare the driver's values with SAP's jConnect over a
corpus of queries (Java 17+; see [`docs/TESTING.md`](docs/TESTING.md) §4):

```sh
tools/dev-setup.sh --jconnect                  # extracts jConnect once (a 3.3 GB pull)
RUN_DIFFERENTIAL=1 npm run test:differential
```

Contributors (human or AI) should start with [`CLAUDE.md`](CLAUDE.md).
