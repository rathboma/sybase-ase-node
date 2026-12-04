# sybase-ase-node

[![CI](https://github.com/rathboma/sybase-ase-node/actions/workflows/ci.yml/badge.svg)](https://github.com/rathboma/sybase-ase-node/actions/workflows/ci.yml)

A pure TypeScript driver for **SAP (Sybase) Adaptive Server Enterprise**. It
speaks the TDS 5.0 wire protocol directly, with no native addons, no Java
bridge and no ODBC/FreeTDS, and has no runtime dependencies.

- Queries with `?` and `:name` parameters, all result sets, row counts and
  messages, and exact values by default (`bigint`, decimal strings, dates
  as the server holds them)
- Streaming with backpressure, cancel and timeouts that leave the
  connection usable
- Stored procedures with output parameters and return status
- Prepared statements, compiled once on the server and run many times
- `executeMany()`: one statement for many rows of values, in one round trip
- Transactions with savepoints, and a connection pool
- RSA-encrypted passwords, TLS, any ASE character set
- ESM and CommonJS, with types

> **Status: pre-1.0, not yet on npm.** Everything below works and is tested
> against live servers. The API may still change before 1.0. See the
> [plan](https://github.com/rathboma/sybase-ase-node/blob/main/docs/PLAN.md).

**Contents:** [Install](#install) · [Quick start](#quick-start) ·
[Connecting](#connecting) · [Queries](#queries) ·
[Parameters](#parameters) · [Many rows at once](#many-rows-at-once) ·
[Streaming](#streaming) ·
[Cancel and timeouts](#cancel-and-timeouts) ·
[Stored procedures](#stored-procedures) ·
[Prepared statements](#prepared-statements) · [Transactions](#transactions) ·
[Pool](#pool) · [COMPUTE rows](#compute-rows) · [Values](#values) ·
[Errors](#errors) · [ASE gotchas](#ase-gotchas) ·
[Paging a table](#paging-a-table) · [Character sets](#character-sets) ·
[TLS](#tls) · [Debugging](#debugging) · [Examples](#examples) ·
[API reference](#api-reference) · [Development](#development)

## Why

Today Node can only reach ASE through a JVM running SAP's jConnect, native
FreeTDS bindings, or ODBC. Those are awkward to install (especially in
Electron apps like [Beekeeper Studio](https://www.beekeeperstudio.io)) and
hard to debug. A protocol-level TypeScript driver installs anywhere Node
runs.

## Install

```sh
npm install sybase-ase-node
```

Until the first release is on npm, build it from a clone (`npm ci && npm
run build`) and install the folder.

**Node** 22.12 or later. The package is ESM and CommonJS
(`require('sybase-ase-node')` works), with TypeScript types for both.

**Servers.** Every change is tested against:

| Server | Server charset | Notes |
|---|---|---|
| ASE 16.0 SP03 PL02 | iso_1 | 2 KB pages; Node 22 and 24 |
| ASE 15.7 ESD#1 | utf8 | also its SSL port, TLS 1.0 |

Earlier 16.0 service packs and other 15.x releases should work but aren't
tested yet; a compatibility run over more versions comes before 1.0
([#46](https://github.com/rathboma/sybase-ase-node/issues/46)). ASE 15.0.2
or later is needed for an encrypted password; for an older server, set
`passwordEncryption: 'prefer'` to let the login fall back to sending it in
clear (use TLS then). Microsoft SQL Server
speaks TDS 7, which this driver doesn't: use
[tedious](https://www.npmjs.com/package/tedious) for it.

## Quick start

```ts
import { connect } from 'sybase-ase-node';

const conn = await connect({
  host: 'db.example.com',
  port: 5000,
  user: 'app',
  password: process.env.ASE_PASSWORD,
  database: 'sales',
});

const { rows } = await conn.query(
  'select id, name, total from orders where customer = ? and placed > ?',
  [42, '2026-01-01'],
);
console.log(rows); // [{ id: 1, name: 'Widgets', total: '199.90' }, ...]

await conn.close();
```

The same from CommonJS: `const { connect } = require('sybase-ase-node')`.
[`examples/`](https://github.com/rathboma/sybase-ase-node/tree/main/examples)
has runnable scripts for each feature below.

## Connecting

`connect(options)` connects, logs in (the password RSA-encrypted), runs the
session setup and resolves with a `Connection`. The options that matter
most:

| Option | Default | |
|---|---|---|
| `host`, `port` | port `5000` | where the server listens |
| `user`, `password` | | the login |
| `database` | the login's default | `use`d after login |
| `appName` | `sybase-ase-node` | shown in `sysprocesses.program_name` |
| `clientHostName`, `clientProcessId` | host name, process id | shown in `sysprocesses.hostname` and `hostprocess` |
| `newPassword` | | changes an expired password while connecting ([Errors](#errors)) |
| `passwordEncryption` | `'require'` | `'prefer'` sends it in clear to a server too old to encrypt it; `'disable'` never encrypts |
| `charset` | `'utf8'` | the client charset ([Character sets](#character-sets)) |
| `tls` | off | `true` or `tls.connect` options, for an SSL port ([TLS](#tls)) |
| `connectTimeoutMs` | `15000` | the whole connect, login included |
| `requestTimeoutMs` | none | default timeout for each request |
| `cancelTimeoutMs` | `5000` | how long a cancel may take before the connection is dropped |
| `keepAlive` | `true` | TCP keepalive, after 30 s idle |
| `padFixedLength` | `false` | pad nullable `char(n)` and `binary(n)` values to their length, as jConnect does |
| `rowMode` | `'object'` | rows as objects, or `'array'` |
| `types` | exact | how bigint, decimal and date values decode ([Values](#values)) |
| `textSize` | 2 GB | `set textsize`; ASE's own default cuts text and image values at 32 KB |
| `session` | | `quotedIdentifier` (on), `chained` (off), `ansiNull`, `isolationLevel`, and `init` SQL run after login |
| `socket` | TCP | a function that opens the stream, for an SSH tunnel say |
| `signal` | | an `AbortSignal` that aborts the connect |
| `debug` | | a hook that hears every packet and token ([Debugging](#debugging)) |

[`ConnectOptions`](https://rathboma.github.io/sybase-ase-node/interfaces/sybase-ase-node.ConnectOptions.html)
in the API reference has them all.

`connect()` and `createPool()` also take a connection URL. Percent-encode
the user, password and database (`encodeURIComponent`). The query may set
`appName`, `clientHostName`, `clientProcessId`, `language`, `charset`,
`passwordEncryption`, `rowMode`, `packetSize`, `textSize`, the three
timeouts, and `tls`, `keepAlive` and `padFixedLength` (`true`/`false`); there a `+` is a space
(write `%2B`), and an empty value means the default. Any other name is
refused, `newPassword` included. For the rest (TLS certificates, `session`,
hooks, pool sizes), pass options after the URL; they win over its own:

```ts
const conn = await connect('sybase://ase_test:pw@localhost:5000/ase_node_test?charset=utf8');
const pool = createPool(process.env.ASE_URL!, { max: 10 });
```

A connection runs one request at a time and queues the rest in order, so
several callers can share one for reads. Transactions, temp tables, `use`
and `set` belong to the connection, though: a request another caller makes
during a `transaction()` runs inside it, and is rolled back with it. Give
each unit of work its own connection, from a [pool](#pool). The connection
tells you about the session:

```ts
conn.serverInfo;     // { name: 'ASE', version: '16.0.3.2', tdsVersion: '5.0.0.0' }
conn.database;       // 'sales', kept up to date after a `use`
conn.spid;           // the server process id, for sp_who or kill
conn.charset;        // 'utf8'
conn.inTransaction;  // as the server reports after each statement
conn.state;          // 'ready' | 'busy' | 'cancelling' | 'closing' | 'closed'
conn.on('close', (error) => { /* error says why, unless close() did it */ });
```

What the server said while the connection opened is in
`conn.loginMessages`, in order: it came before `connect()` resolved, so
no `'message'` listener could hear it. Look there for warnings a GUI
should show, such as 4023 (the password expires soon) or 4017 (the
`language` asked for is unknown, so the server's default is used):

```ts
const expiring = conn.loginMessages.find((m) => m.number === 4023);
if (expiring) console.warn(expiring.message); // 'Your password will expire in    1.0 days.'
```

`close()` logs out; `destroy()` drops the socket. Both connections and
pools support `await using` (Node 24+, or TypeScript compiling it).

## Queries

`query(sql, params?, options?)` runs a batch and resolves once its whole
response is in:

```ts
const result = await conn.query(`
  print 'starting'
  update orders set status = 'late' where due < getdate()
  select count(*) as late from orders where status = 'late'
  select top 5 * from orders order by due
`);

result.rows;        // the first result set's rows: [{ late: 12 }]
result.resultSets;  // every result set, each with `columns` and `rows`
result.rowCounts;   // [12, 1, 5]: rows changed, or returned, per statement
result.messages;    // [{ number: 0, severity: 10, message: 'starting', ... }]
```

`rowCounts` also has the counts of statements inside procedures and
triggers, in the order they ran: an `insert` into a table whose trigger
updates 3 rows gives `[3, 1]`, as jConnect's `getUpdateCount()` does by
default. `statementCounts` has one count per statement of the request
(`[1]`), as jConnect with `IGNORE_DONE_IN_PROC=true`; a procedure call or
a prepared statement counts as one statement, its last count. For "rows
affected", use it. A `done` event's `token` tells them apart (`DONEINPROC`
for a statement inside a procedure or trigger).

A batch can hold many statements, separated by whitespace (not `;`, see
[ASE gotchas](#ase-gotchas)). Each result set's `columns` describe its
columns: `name`, `type` (`'varchar'`, `'numeric'`...), `length`,
`precision`, `scale`, `nullable`, `identity`, and for a table's column its
`table`, `schema` and `catalog`.

Rows are objects keyed by column name. Pass `{ rowMode: 'array' }` (per
query, or on the connection) for arrays in column order, which keep both
columns of `select a.id, b.id`; in an object the later one wins. In
TypeScript, `query<Row>()` types the rows.

A server error rejects the query with a `ServerError` once the server has
finished the batch, so the connection is ready for the next request (see
[Errors](#errors)). Pass `errors: 'report'` to get the results instead,
every result set around a failing statement kept and the error among the
messages, the way a script runner shows them.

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

The driver picks each value's type: a number as `int`, `bigint` or `float`, a
`bigint` as `bigint`, a string as `varchar` (as `univarchar` when the
server's charset can't hold it), a `Buffer` as `varbinary`, a `Date` as
`bigdatetime`, a boolean as `bit`, `null` as NULL; strings and buffers of
any size go whole. Give a type with `{ type, value }`, the type being one
of `sql.Int`, `sql.VarChar(20)`, `sql.Decimal(10, 2)`, `sql.Date`... or an
ASE type name (`'univarchar'`). A value that can't be sent is an `EPARAM`
error, before anything is sent. Parameters name values, not identifiers:
a table or column name has to be in the SQL text.

ASE doesn't convert a string to a number by itself, so a `numeric`,
`decimal` or money value read back as a string (the default) has to go
back with its type: `{ type: sql.Decimal(10, 2), value: row.total }`.
As a bare string it fails with error 257.

## Many rows at once

`executeMany()` runs one `insert`, `update` or `delete` once per row of
values, sending the rows together (batched parameters, a request per packet):
many times faster than a loop of `query()`, above all inside a
transaction ([`docs/benchmarks.md`](https://github.com/rathboma/sybase-ase-node/blob/main/docs/benchmarks.md#inserts)).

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
On ASE 16.0 SP03 a NULL numeric or decimal in the first row of a request
does the same. The driver works around that one: a request it starts with
such a row describes the NULL as an int. Where the parameter is part of an
expression (`isnull(?, 1.25)`), type it otherwise or use `query()`.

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

The events are `columns`, `row`, `done` (with its `rowCount`), `message`
and `returnStatus`. Read an execution to its end or leave the loop
(`break` cancels it on the server, and so does `await using` at the end of
its scope): one never read holds the connection until `close()` (or
`pool.end()`), which cancels it. Don't run another query
on the same connection inside the loop: it waits for the loop, which waits
for it. A server error comes as a `message` event, and the loop throws a
`ServerError` after the last event, unless `errors: 'report'`.
[`stream-to-csv.mjs`](https://github.com/rathboma/sybase-ase-node/blob/main/examples/stream-to-csv.mjs)
exports a table to a file with backpressure all the way through.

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
needs. `timeoutMs` counts the server's time: from when the request is
sent, not while it waits behind others, and not while a streamed result
waits for a slow reader (an export writing to a slow disk isn't timed
out). So it won't free a connection whose execution nobody reads, or
whose reader stopped (a client that went away mid-download):
`signal: AbortSignal.timeout(ms)` bounds the whole thing, waiting and
reading included. A
cancel doesn't undo the statements that had finished, but stopping one
that changes data can make ASE roll back the whole transaction (the
error's message then says so), so check `conn.inTransaction` after a
cancel. If the server doesn't acknowledge a cancel within
`cancelTimeoutMs` (5 s), the connection is closed and the request fails
with `ECANCEL_TIMEOUT`. TCP keepalive is on (`keepAlive`), so a connection
whose server has silently gone closes instead of hanging.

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
a length. A named or output `numeric` or `decimal` parameter needs the
procedure's precision and scale: ASE 16.0 misreads a named one of another
size. A positional input may leave them out (`[{ type: sql.Decimal, value:
'1.5' }]`); the server converts it, and a value with more decimals than the
procedure declares is error 241, one with too many digits 247. Leave a named parameter out, or `undefined`, for its default; in an
array, `undefined` is NULL. An error inside the procedure rejects with a
`ServerError` naming the procedure and line, once the whole response is
in; its `partial` holds the return status and anything the procedure
returned before.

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

Placeholders are `?` or `:name`, but ASE compiles them only where it can
tell their type: in a WHERE clause, an UPDATE's SET and an INSERT's VALUES.
Anywhere else (`select ? as a`, `exec p ?`) ASE won't precompile the
statement (error 7332), so it runs as `query()` would, each time, as
jConnect does; its `ps.precompiled` is `false`. The tables a statement
names, temp tables too, must exist when it is prepared. `ps.parameters`
has the type the server inferred for each placeholder and `ps.columns` the
result set it describes; `ps.execute()` streams as `conn.execute()` does.
The server won't turn a string into a number (error 257), so the driver
does: an untyped string for an int or float placeholder is sent as that
type, and one for a numeric or money placeholder as a numeric of its own
scale, never rounded (a value with more decimals than the placeholder
takes is the server's error 241, in a WHERE clause too, as for a typed
`Decimal(12, 4)`; `query()` gets 3624 there instead). A fallback statement
isn't checked by the server until it runs: a missing table is an error of
the first execution, and it runs in the current database. A statement belongs to its connection:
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
  const { rows } = await tx.query('select convert(int, @@identity) as id');
  await tx.query('insert order_lines (order_id, sku) values (?, ?)', [rows[0].id, 'A-1']);
  return rows[0].id;
}, { isolationLevel: IsolationLevel.SERIALIZABLE });   // optional, 0-3
```

Make the transaction's requests through `tx`, and await them; return to
commit and throw to roll back (`tx.commit()` is refused). When the server
rolls a transaction back by itself (a deadlock, an error that aborts the
batch), ASE runs what follows outside any transaction, each statement
committing on its own. `tx` refuses those requests with `ETRANSACTION`
instead, and `transaction()` rejects rather than pretend it committed. It
also refuses to start while another `transaction()` runs on the
connection, or while a transaction is already open (in chained mode, after
a statement that opened one): it won't commit work it didn't begin.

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
`pool.execute()`, `pool.callProcedure()` and `pool.executeMany()` take a
connection for one request; `acquire()` or `withConnection()` keeps one for longer (a GUI's
editor tab, an export), and `pool.transaction()` for a transaction.

```ts
import { createPool } from 'sybase-ase-node';

const pool = createPool({ host, user, password, database, max: 10, idleTimeoutMs: 30_000 });
const { rows } = await pool.query('select * from users where id = ?', [42]);

await pool.withConnection(async (conn) => {
  await conn.query('create table #work (id int)');   // a temp table lives on one connection
  try {
    // ...
  } finally {
    await conn.query('drop table #work');            // or the next holder finds it there
  }
});

await using conn = await pool.acquire();      // given back at the end of the scope
for await (const row of conn.execute('select * from big_table').rows()) write(row);

pool.stats;                                   // { total, idle, busy, pending }
await pool.end();                             // waits for the work in flight, closes everything
```

A connection given back is reset before it is handed out again: a
transaction left open is rolled back and a `use` undone (`onRelease`;
pass a function to reset more), and the handle given out stops working,
so a stale reference can't reach the next holder. TDS 5.0 has no way to
reset a whole session, so temp tables and `set` options a request changed
stay with the connection. In chained mode, work not committed before the
connection goes back is rolled back. Callers wait in order, for at most
`acquireTimeoutMs` (30 s, then `EPOOL_TIMEOUT`). Idle connections beyond
`min` close after `idleTimeoutMs`; `maxLifetimeMs` retires old ones;
`validate: 'onAcquire'` pings an idle connection before handing it out.

When the pool's own work on a connection fails where no caller would see
it, the pool closes that connection and emits `'connectionError'` with the
error and a `phase`: `connect` (opening one for `min`), `validate` (the
ping), `reset` (deallocating statements, the rollback or `use` after a
release), `onRelease` (your
function threw) or `idle` (the server dropped an idle connection). It
isn't `'error'`, so a pool without a listener doesn't crash; log it:

```ts
pool.on('connectionError', ({ error, phase }) => log.warn({ error, phase }, 'pool connection failed'));
```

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

Values come back exact by default:

| ASE type | JavaScript | With `types` |
|---|---|---|
| tinyint, smallint, int, unsigned smallint, unsigned int | `number` | |
| bigint, unsigned bigint | `bigint` | `bigint: 'string'` or `'number'` (lossy past 2⁵³) |
| real, float | `number` | |
| numeric, decimal, money, smallmoney | `string`: `'-123.4500'`, every digit of the scale | `decimal: 'number'` (lossy) |
| bit | `boolean` | |
| char, varchar, nchar, nvarchar, text, unichar, univarchar, unitext, sysname | `string` | |
| binary, varbinary, image, timestamp | `Buffer` | |
| datetime | `'2026-10-12 13:14:15.996'` | `dateTime: 'date'`: a `Date` |
| smalldatetime | `'2026-10-12 13:14:00'` | the same |
| date | `'2026-10-12'` | the same |
| time | `'13:14:15.996'` | a `Date` on 1900-01-01 |
| bigdatetime | `'2026-10-12 13:14:15.123456'` | a `Date`, to the millisecond |
| bigtime | `'13:14:15.123456'` | a `Date` on 1900-01-01, to the millisecond |
| NULL | `null` | |

Dates and times are strings of the server's wall-clock time, with no time
zone applied, because ASE stores none. The `types` option trades exactness
for convenience, on the connection or per query:

```ts
const conn = await connect({ host, user, password, types: { dateTime: 'date' } });
await conn.query('select getdate()', [], { types: { bigint: 'string', decimal: 'number' } });
```

With `dateTime: 'date'`, `timeZone: 'utc'` (the default) puts the server's
time in the `Date`'s UTC fields, and `'local'` in its local ones. A
`bigint` can't go through `JSON.stringify`; use `bigint: 'string'` where
rows become JSON. A `Date` parameter is sent from its UTC fields, or its
local ones under `timeZone: 'local'`. It goes as a `bigdatetime`, exact to
the millisecond; a server without that type (before ASE 15.5) gets a
`datetime`, rounded to 1/300 second, from 1753-01-01 on.

## Errors

Every error from the server, the network or the data is an `AseError`
with a `code` to switch on. Errors the server reports are a `ServerError`,
its subclass, with the server's fields. Misuse, such as an unknown option
or a query that isn't a string, is a plain `TypeError` or `RangeError`.

```ts
import { isAseError, ServerError } from 'sybase-ase-node';

try {
  await conn.query('insert users (id, name) values (?, ?)', [1, 'Ada']);
} catch (error) {
  if (error instanceof ServerError && error.number === 2601) {
    // duplicate key: error.message, error.severity, error.procedure, error.line,
    // error.messages (everything the batch printed), error.partial (its results),
    // error.row (for executeMany(), the row that failed)
  } else if (isAseError(error) && error.code === 'ETIMEOUT') {
    // ...
  } else throw error;
}
```

| Code | Means | The connection |
|---|---|---|
| `ESERVER` | the server reported an error (severity above 10): a `ServerError` | usable, unless the server ended the session (severity 20 and up) |
| `ELOGIN` | the server refused the login: a `ServerError` (4002 for a wrong password, 4022 for an expired one) | never opened |
| `ECONNECT` | the TCP connection couldn't be opened | never opened |
| `ETLS` | the TLS handshake or options failed, or a TLS port was reached without `tls` | never opened, or closed |
| `ETIMEOUT` | a connect, request or pool timeout ran out | usable after a request timeout |
| `ECANCEL` | the request or connect was cancelled | usable after a request |
| `ECANCEL_TIMEOUT` | the server didn't acknowledge a cancel in time | closed |
| `ESOCKET` | the socket failed | closed |
| `ECLOSED` | the connection is closed, or the server closed it | closed |
| `EPROTOCOL` | the server sent something that isn't valid TDS, or a feature the driver lacks | closed |
| `ECHARSET` | text couldn't be converted to or from the session's charset | usable, unless it was in a response |
| `EPARAM` | parameters that can't be sent: a count mismatch, or a value its type can't hold | usable: nothing was sent |
| `ETRANSACTION` | `transaction()` couldn't commit as asked: the server had rolled back, or `fn` ended the transaction itself | usable, unless a rollback failed: then closed |
| `EPOOL_TIMEOUT` | no pooled connection came free within `acquireTimeoutMs` | |

An expired password fails the connect with `ELOGIN` and number 4022. ASE
still lets that login change its password, so ask for a new one and
connect again with `newPassword`: the driver changes it with
`sp_password`, then opens the connection as usual. The new password is
sent as SQL, in clear unless `tls` is on.

```ts
try {
  conn = await connect(options);
} catch (error) {
  if (error instanceof ServerError && error.code === 'ELOGIN' && error.number === 4022) {
    conn = await connect({ ...options, newPassword: await askForNewPassword() });
  } else throw error;
}
```

`instanceof` and `isAseError()` work across copies of the package (its ESM
and CommonJS builds, or two versions in one `node_modules`). Warnings and
`print` output (severity 10 or less) never throw: they are in
`result.messages`, and in `message` events while streaming.

## ASE gotchas

Things that surprise people coming from other databases, each checked on
ASE 16.0 SP03 and 15.7:

- **`;` is not a statement separator.** `select 1; select 2` fails with
  error 102. Separate statements in a batch with whitespace or a newline.
  `go` is an isql command, not SQL: split scripts on it yourself.
- **Pagination** is `select top 10 ...`, or from ASE 16.0 SP02 PL05
  `... order by x rows limit 10 offset 20`. ANSI `offset ... fetch`, a
  bare `limit` and `row_number() over` are syntax errors. See
  [Paging a table](#paging-a-table).
- **An empty string comes back as one space.** ASE stores `''` in a
  `varchar` as `' '` (and `datalength('')` is 1), whether it came as a
  literal or a parameter. Trim, or store NULL, if the difference matters.
- **No `RETURNING` or `OUTPUT`.** Read the new identity with `select
  @@identity` in the same batch or transaction, on the same connection.
  It's a `numeric`, so it comes back as a string; `select convert(int,
  @@identity)` gives a number.
- **Strings don't convert to numbers implicitly.** A string parameter
  compared with or stored in a numeric column fails with error 257: send a
  number, or the string with its type (`sql.Decimal(10, 2)`).
- **No multi-row `values`.** `insert t values (1), (2)` fails: insert
  one row per statement, or `insert ... select`.
- **`print` output is a message**, in `result.messages`, not a result set.
- **Text and image values are cut at `@@textsize`**, 32 KB by default in
  other clients. The driver sets it to 2 GB (`textSize`).
- **`create procedure` takes the rest of its batch as its body**, and
  `create trigger` too: send each in a `query()` of its own.
- **A `not null` `char(n)` comes back padded with spaces** to its length.
  ASE stores a nullable `char` as a `varchar`, so that one isn't, and a
  nullable `binary(n)` loses its trailing zeros. `padFixedLength: true`
  pads both, as jConnect does; the server pads the `char` to n bytes of
  the session charset, so where that's utf8 and the server's isn't, a
  value with accents gets fewer blanks.
- **Quoted identifiers are on** (`session.quotedIdentifier`), so
  `"Order Date"` is a name and strings take single quotes; `[Order Date]`
  works too.
- **`= NULL` matches NULLs** (`session.ansiNull` is off, ASE's own
  default), so `where x = null` finds the rows where `x` is NULL. SAP's
  ODBC driver turns `ansinull` on and quoted identifiers off by default,
  so SQL written for an ODBC tool can behave differently here: set
  `session: { ansiNull: true, quotedIdentifier: false }` to match it.
  jConnect turns quoted identifiers on, as this driver does.

## Paging a table

ASE has no paging syntax that works on every version. Checked on 16.0
SP03, 16.0 SP02 PL02 and 15.7 ESD#1:

- **`rows limit n offset m`** works from ASE 16.0 SP02 PL05. Older servers,
  15.7 and earlier 16.0 patch levels included, reject it with error 156.
  `@@version` doesn't always show the patch level, so try it once per
  connection and remember the answer.
- **`select top N`** works everywhere, but N must be a literal number (not a
  variable or parameter), and `top` can't skip rows. For page N, ask for
  `top (offset + limit)` and drop the first `offset` rows on the client.
  Deep pages transfer every row before them, so stream with `execute()`.
- **Keyset paging** (`where id > @lastId order by id` with `top`, or with
  `set rowcount n`) is the fastest on big tables with a unique key. `set
  rowcount` lasts for the rest of the session, so reset it with `set
  rowcount 0`, or a pooled connection will cut short the next query too.
- **Cursors** (`fetch absolute`) work, but `declare cursor` has to be alone
  in its batch, so each page takes several round trips.

```ts
import { ServerError } from 'sybase-ase-node';

const noRowsLimit = new WeakSet(); // connections whose server lacks it

// from and orderBy are SQL text: pass only names you trust, never user input.
async function page(conn, from, orderBy, offset, limit) {
  if (!noRowsLimit.has(conn)) {
    try {
      const sql = `select * from ${from} order by ${orderBy} rows limit :limit offset :offset`;
      return (await conn.query(sql, { limit, offset })).rows;
    } catch (error) {
      if (!(error instanceof ServerError) || error.number !== 156) throw error;
      noRowsLimit.add(conn);
    }
  }
  const top = Number(offset) + Number(limit); // top takes only a literal
  return (await conn.query(`select top ${top} * from ${from} order by ${orderBy}`)).rows.slice(offset);
}
```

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

Then `node tools/capture-dump.mjs session.jsonl` (in a clone of this
repository) outlines it, message by message. The recording includes the
login, so keep it private. APM tools can subscribe to the
`sybase-ase-node:query` diagnostics_channel tracing channel, which traces
every `query()`, `callProcedure()`, `executeMany()` and prepared
statement execution. Streamed `execute()` calls aren't traced.

## Examples

[`examples/`](https://github.com/rathboma/sybase-ase-node/tree/main/examples)
holds scripts that run against a server (the docker one by default, see
[Development](#development)), and run in CI. They import the package by
name, so build it first in a clone (`npm ci && npm run build`):

| Script | Shows |
|---|---|
| [`basic-query.mjs`](https://github.com/rathboma/sybase-ase-node/blob/main/examples/basic-query.mjs) | connecting, parameters, `executeMany()`, several result sets, messages, `@@identity` |
| [`stream-to-csv.mjs`](https://github.com/rathboma/sybase-ase-node/blob/main/examples/stream-to-csv.mjs) | `execute()` streaming to a file with backpressure |
| [`stored-procedure.mjs`](https://github.com/rathboma/sybase-ase-node/blob/main/examples/stored-procedure.mjs) | output parameters, return status, errors in a procedure |
| [`transaction.mjs`](https://github.com/rathboma/sybase-ase-node/blob/main/examples/transaction.mjs) | commit, rollback, savepoints, by hand |
| [`pool.mjs`](https://github.com/rathboma/sybase-ase-node/blob/main/examples/pool.mjs) | pooled queries, a held connection, a pooled transaction |
| [`catalog.mjs`](https://github.com/rathboma/sybase-ase-node/blob/main/examples/catalog.mjs) | what a database GUI reads: databases, tables, columns, indexes, keys, procedures and their source (given no table, it creates and drops demo objects) |

```sh
ASE_HOST=db.example.com ASE_USER=me ASE_PASSWORD=... ASE_DATABASE=mydb node examples/catalog.mjs my_table
```

## API reference

The [API reference](https://rathboma.github.io/sybase-ase-node/) documents
every export, option and event, generated from the source by TypeDoc
(`npm run docs:api` builds it into `api-docs/`). The
[changelog](https://github.com/rathboma/sybase-ase-node/blob/main/CHANGELOG.md)
lists what changed.

## Docs

- [Plan and milestones](https://github.com/rathboma/sybase-ase-node/blob/main/docs/PLAN.md)
- [Architecture](https://github.com/rathboma/sybase-ase-node/blob/main/docs/ARCHITECTURE.md)
- [Testing strategy](https://github.com/rathboma/sybase-ase-node/blob/main/docs/TESTING.md)
- [Protocol reference](https://github.com/rathboma/sybase-ase-node/tree/main/docs/protocol):
  TDS 5.0 packets and login, datatypes, commands and tokens
- Research: [what SAP's clients send on the wire](https://github.com/rathboma/sybase-ase-node/blob/main/docs/research/reference-clients.md),
  [ecosystem, API and toolchain](https://github.com/rathboma/sybase-ase-node/blob/main/docs/research/ecosystem.md)

## Development

Needs Node 22.18 or later for the dev tooling (the published package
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

`npm test` includes a few thousand fuzz cases from a fixed seed; run them at
length, from a new seed, with `FUZZ_RUNS=2000 npm run test:fuzz` (some five
minutes) ([`docs/TESTING.md`](https://github.com/rathboma/sybase-ase-node/blob/main/docs/TESTING.md) §1).

Integration tests, the examples among them, need a live ASE. They skip
when `ASE_HOST` is unset:

```sh
tools/ase.sh up            # ASE 16.0 on localhost:5000 (tools/dev-setup.sh on a fresh machine)
ASE_HOST=127.0.0.1 npm run test:integration
```

Benchmarks read a million rows through the parser alone, the whole driver
and, with a server, live and through jConnect
([`docs/benchmarks.md`](https://github.com/rathboma/sybase-ase-node/blob/main/docs/benchmarks.md) has the results):

```sh
npm run bench
```

Differential tests compare the driver's values with SAP's jConnect over a
corpus of queries (Java 17+; see [`docs/TESTING.md`](https://github.com/rathboma/sybase-ase-node/blob/main/docs/TESTING.md) §4):

```sh
tools/dev-setup.sh --jconnect                  # extracts jConnect once (a 3.3 GB pull)
RUN_DIFFERENTIAL=1 npm run test:differential
```

Releases: run the tests, then `bin/make-release.sh` on an up-to-date
`main`. It suggests the next version, bumps `package.json`, and pushes the
commit and its `vX.Y.Z` tag.
[`release.yml`](https://github.com/rathboma/sybase-ase-node/blob/main/.github/workflows/release.yml)
then checks the tag matches `package.json`, builds and checks the package,
and publishes to npm (`next` for a prerelease such as `1.3.0-beta.1`, else
`latest`).

Contributors (human or AI) should start with
[`CLAUDE.md`](https://github.com/rathboma/sybase-ase-node/blob/main/CLAUDE.md).

## License

[Apache-2.0](https://github.com/rathboma/sybase-ase-node/blob/main/LICENSE)
