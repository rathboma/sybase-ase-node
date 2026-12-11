# sybase-ase-node

[![CI](https://github.com/rathboma/sybase-ase-node/actions/workflows/ci.yml/badge.svg)](https://github.com/rathboma/sybase-ase-node/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/sybase-ase-node)](https://www.npmjs.com/package/sybase-ase-node)

A Node.js driver for **SAP (Sybase) Adaptive Server Enterprise (ASE)**,
written in TypeScript.

It talks to the server directly over ASE's own wire protocol (TDS 5.0). No
Java, no ODBC, no FreeTDS, no native addons, and no runtime dependencies.
`npm install` and you're done, on any platform Node runs on, Electron
included.

We built it for [Beekeeper Studio](https://www.beekeeperstudio.io), and it's
free to use in anything else.

> **Status: 0.x.** Everything below works and is tested against live
> servers on every change. The API may still change before 1.0.

## Features

- Promise API, ESM and CommonJS, TypeScript types included
- Parameters with `?` or `:name`, sent apart from the SQL text
- Every result set, row count and server message from a batch
- Streaming for big results, with backpressure
- Cancel any query, and timeouts that leave the connection usable
- Stored procedures with output parameters and return status
- Prepared statements
- Insert, update or delete many rows at once, with far fewer round trips (`executeMany()`)
- Transactions, with savepoints and isolation levels
- A connection pool
- Encrypted passwords by default, and TLS
- Any ASE character set
- Exact values by default: `bigint` stays a `bigint`, decimals stay strings

## Compared with SAP's Node.js driver

SAP's own Node.js driver for ASE is
[`sapase`](https://www.npmjs.com/package/sapase)
([source](https://github.com/SAP-archive/ase-nodejs-async-odbc-interface)),
a native addon over SAP's ASE ODBC driver. SAP has archived it: the
repository is read-only and marked "not currently maintained", and the last
npm release (1.0.4) was in January 2021.

The table compares with `sapase` 1.0.4, from its README and the code in its
npm package.

| | sybase-ase-node | `sapase` (SAP) |
|---|---|---|
| Install | `npm install` | `npm install`, plus SAP's ASE ODBC driver (from the SDK for SAP ASE) and an `odbc.ini` |
| Native code | None | C++ addon, built with node-gyp if no prebuilt binary fits |
| Electron | Works as is | Needs its native binary for the platform, plus SAP's ODBC driver on the user's machine |
| Platforms | Anywhere Node 22.12+ runs (CI: Linux, macOS, Windows) | Linux and Windows |
| Maintained | Yes | No, archived by SAP |
| License | Apache-2.0 | Apache-2.0 (the ODBC driver it needs is SAP's proprietary software) |
| Promise API | Yes | Yes, and callbacks |
| TypeScript types | Yes | No |
| Parameters | `?` and `:name`, with optional types | `?` only |
| Multiple result sets per batch | Yes | No, only the first comes back |
| Server messages (`print`, warnings) | Yes | No, only errors |
| Streaming large results | Yes, with backpressure | No, every row is fetched before the call returns |
| Cancel a running query | Yes | No |
| Query timeouts | Yes | Not in its API |
| Stored procedures, output parameters | Yes | Yes |
| Procedure return status | Yes | No |
| Prepared statements | Yes | Yes |
| Batched inserts (`executeMany()`) | Yes | No |
| Transactions | Yes, with savepoints and isolation levels | Begin, commit, rollback, isolation level |
| Connection pool | Yes | No |
| Password encryption | Yes, on by default | Left to the ODBC driver's settings |
| TLS | Yes | Left to the ODBC driver's settings |
| Character sets | Any ASE charset | Left to the ODBC driver's settings |
| Catalog helpers (`tables()`, `columns()`) | No, use SQL ([`catalog.mjs`](https://github.com/rathboma/sybase-ase-node/blob/main/examples/catalog.mjs)) | Yes |

The [`sybase`](https://www.npmjs.com/package/sybase) package on npm isn't
SAP's: it's a community wrapper that runs SAP's jConnect in a Java child
process.

## Install

```sh
npm install sybase-ase-node
```

You need **Node 22.12** or later.

The driver is tested on every change against:

| Server | Server charset | Notes |
|---|---|---|
| ASE 16.0 SP03 PL02 | iso_1 | 2 KB pages |
| ASE 15.7 ESD#1 | utf8 | plus its SSL port (TLS 1.0) |

Other 16.0 service packs and 15.x releases should work, but aren't tested
yet. ASE 15.0.2 or later is needed for encrypted passwords (see
[Connecting](#connecting) for older servers).

This driver is for ASE only. For Microsoft SQL Server, use
[tedious](https://www.npmjs.com/package/tedious).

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

From CommonJS: `const { connect } = require('sybase-ase-node')`.

## Contents

- [Connecting](#connecting)
- [Running queries](#running-queries)
- [Parameters](#parameters)
- [Streaming large results](#streaming-large-results)
- [Cancel and timeouts](#cancel-and-timeouts)
- [Stored procedures](#stored-procedures)
- [Prepared statements](#prepared-statements)
- [Inserting many rows](#inserting-many-rows)
- [Transactions](#transactions)
- [Connection pool](#connection-pool)
- [Data types](#data-types)
- [Large text and binary values](#large-text-and-binary-values)
- [Errors](#errors)
- [TLS](#tls)
- [Character sets](#character-sets)
- [ASE gotchas](#ase-gotchas)
- [Paging a table](#paging-a-table)
- [Debugging](#debugging)
- [Examples](#examples)
- [What's not supported yet](#whats-not-supported-yet)
- [API reference](#api-reference)

## Connecting

`connect(options)` opens the connection, logs in and resolves with a
`Connection`. These are the options you're most likely to need:

| Option | Default | What it does |
|---|---|---|
| `host`, `port` | port `5000` | where the server listens |
| `user`, `password` | | the login |
| `database` | the login's default | the database to `use` after login |
| `appName` | `sybase-ase-node` | shown in `sysprocesses.program_name` |
| `clientHostName`, `clientProcessId` | host name, process id | shown in `sysprocesses.hostname` and `hostprocess` |
| `newPassword` | | changes an expired password while connecting (see [Errors](#errors)) |
| `passwordEncryption` | `'require'` | `'prefer'` falls back to a plain-text password on servers too old to encrypt it; `'disable'` never encrypts |
| `charset` | `'utf8'` | the client charset (see [Character sets](#character-sets)) |
| `tls` | off | `true`, or `tls.connect` options (see [TLS](#tls)) |
| `connectTimeoutMs` | `15000` | time allowed for the whole connect, login included |
| `requestTimeoutMs` | none | default timeout for every request |
| `cancelTimeoutMs` | `5000` | how long a cancel may take before the connection is dropped |
| `keepAlive` | `true` | TCP keepalive, after 30 s idle |
| `packetSize` | the server's default | packet size to ask for (512-65535); bigger can speed up `executeMany()` |
| `rowMode` | `'object'` | rows as objects, or `'array'` |
| `types` | exact | how bigint, decimal and date values come back (see [Data types](#data-types)) |
| `textSize` | 2 GB | `set textsize`, the largest text or image value the server sends |
| `padFixedLength` | `false` | pad nullable `char(n)` and `binary(n)` values to their full length, as jConnect does |
| `session` | | `quotedIdentifier` (on), `chained` (off), `ansiNull` (off), `isolationLevel` (1), and `init` SQL to run after login |
| `socket` | TCP | a function that opens the stream, for an SSH tunnel for example |
| `signal` | | an `AbortSignal` that aborts the connect |
| `debug` | | a hook that sees every packet and token (see [Debugging](#debugging)) |

The full list is in
[`ConnectOptions`](https://rathboma.github.io/sybase-ase-node/interfaces/sybase-ase-node.ConnectOptions.html).
An option name the driver doesn't know is an error, so a typo like
`connectTimeoutMS` won't be silently ignored.

### Connection URLs

`connect()` and `createPool()` also take a URL:

```ts
const conn = await connect('sybase://app:secret@db.example.com:5000/sales?charset=utf8');
const pool = createPool(process.env.ASE_URL!, { max: 10 });
```

- Percent-encode the user, password and database (`encodeURIComponent`).
- The query string can set `appName`, `clientHostName`, `clientProcessId`,
  `language`, `charset`, `passwordEncryption`, `rowMode`, `packetSize`,
  `textSize`, `connectTimeoutMs`, `requestTimeoutMs`, `cancelTimeoutMs`,
  and `tls`, `keepAlive` and `padFixedLength` (`true` or `false`). Any
  other name is an error.
- In the query string a `+` is a space, so write `%2B` for a plus sign. An
  empty value means the default.
- For everything else (TLS certificates, `session`, hooks, pool sizes),
  pass an options object after the URL. Its values win over the URL's.

### Password encryption

The password is sent RSA-encrypted by default
(`passwordEncryption: 'require'`). ASE 15.0.2 and later support this.

For an older server, set `passwordEncryption: 'prefer'`. The driver then
sends the password in plain text if the server can't encrypt it, so use
TLS when you do that.

### About the connection

```ts
conn.serverInfo;     // { name: 'ASE', version: '16.0.3.2', tdsVersion: '5.0.0.0' }
conn.database;       // 'sales', kept up to date after a `use`
conn.spid;           // the server process id, for sp_who or kill
conn.charset;        // 'utf8'
conn.inTransaction;  // whether a transaction is open
conn.state;          // 'ready' | 'busy' | 'cancelling' | 'closing' | 'closed'
conn.on('close', (error) => { /* error says why, unless you called close() */ });
```

Messages the server sent during login, like "your password expires soon"
(4023), are in `conn.loginMessages`:

```ts
const expiring = conn.loginMessages.find((m) => m.number === 4023);
if (expiring) console.warn(expiring.message);
```

### Closing

`close()` logs out cleanly. `destroy()` drops the socket. Connections and
pools both support `await using` (Node 24+, or TypeScript compiling it).

### One request at a time

A connection runs one request at a time and queues the rest in order. That's
fine for a few readers sharing one connection, but transactions, temp
tables, `use` and `set` all belong to the connection. If another caller
sends a query while you're inside a `transaction()`, it runs inside your
transaction. Give each unit of work its own connection, from a
[pool](#connection-pool).

## Running queries

`query(sql, params?, options?)` runs a batch and resolves once the whole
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
result.rowCounts;   // [12, 1, 5]: rows changed or returned, per statement
result.messages;    // [{ number: 0, severity: 10, message: 'starting', ... }]
```

A batch can hold many statements, separated by whitespace or newlines. Not
semicolons: see [ASE gotchas](#ase-gotchas).

**Rows** are objects keyed by column name. Pass `{ rowMode: 'array' }` (per
query, or on the connection) to get arrays instead. Use arrays when two
columns share a name (`select a.id, b.id`): in an object the second one
wins. In TypeScript, `query<Row>()` types the rows.

**Columns.** Each result set's `columns` has the `name`, `type`
(`'varchar'`, `'numeric'`...), `length`, `precision`, `scale`, `nullable`
and `identity` of each column, and for a table's column its `table`,
`schema` and `catalog`.

**Row counts.** `rowCounts` includes statements run inside procedures and
triggers, in the order they ran. An `insert` into a table whose trigger
updates 3 rows gives `[3, 1]`. If you want "rows affected" by your own
statements, use `statementCounts`, which has one count per statement you
sent (`[1]`).

**Errors.** A server error rejects the query with a `ServerError`, once the
server has finished the batch, so the connection is ready for the next
request. Pass `{ errors: 'report' }` to get the results anyway, with the
errors in `messages`. That's what a SQL editor wants.

**COMPUTE rows.** A `select ... compute` returns its totals as separate
result sets, in the order the server sends them. A totals result set has
`compute` set:

```ts
const r = await conn.query('select type, price from titles order by type compute sum(price) by type');
for (const set of r.resultSets) {
  if (set.compute) console.log('subtotal by', set.compute.by, set.rows[0]); // { 'sum(price)': '...' }
  else console.log(set.rows);
}
```

## Parameters

Parameters are sent separately from the SQL text, so they're never
interpreted as SQL. Use `?` with an array, `:name` with an object, or the
`sql` template tag:

```ts
import { sql } from 'sybase-ase-node';

await conn.query('select * from users where id = ? and status = ?', [42, 'active']);
await conn.query('update users set name = :name where id = :id', { id: 42, name: "O'Brien" });
await conn.query(sql`select * from orders where customer = ${customerId}`);
```

Placeholders inside string literals, quoted names and comments are left
alone. Parameters are for values only: table and column names have to be in
the SQL text.

The driver picks a type from the JavaScript value:

| JavaScript | Sent as |
|---|---|
| `number` | `int`, `bigint` or `float` |
| `bigint` | `bigint` |
| `string` | `varchar` (`univarchar` if the server's charset can't hold it) |
| `Buffer` | `varbinary` |
| `Date` | `bigdatetime` |
| `boolean` | `bit` |
| `null` | NULL |

To pick the type yourself, pass `{ type, value }`. The type is one of
`sql.Int`, `sql.VarChar(20)`, `sql.Decimal(10, 2)`, `sql.Date` and so on,
or an ASE type name like `'univarchar'`:

```ts
await conn.query('update orders set total = ? where id = ?', [
  { type: sql.Decimal(10, 2), value: '199.90' },
  42,
]);
```

You need this for decimals. ASE won't turn a string into a number by itself,
and decimals come back as strings, so sending one back as a bare string fails
with error 257. Send it with its type, as above.

A value that can't be sent (the wrong number of parameters, or a value too
big for its type) is an `EPARAM` error, raised before anything goes to the
server.

## Streaming large results

`query()` holds the whole result in memory. For big results use
`execute()`, which takes the same arguments and gives you rows as they
arrive:

```ts
for await (const row of conn.execute('select * from big_table').rows()) {
  write(row);
}
```

Or read every event, to see columns, row counts and messages too:

```ts
for await (const event of conn.execute('select * from big_table', [], { rowMode: 'array' })) {
  if (event.kind === 'columns') writeHeader(event.columns);
  else if (event.kind === 'row') write(event.row);
}
```

The events are `columns`, `row`, `done` (with its `rowCount`), `message` and
`returnStatus`.

When your code falls behind (more than `highWaterMark` events waiting,
1000 by default), the driver stops reading from the server until you catch
up. Memory stays flat however big the result is.

Things to know:

- Read to the end, or `break` out of the loop. Breaking cancels the query
  on the server. An execution you never read holds the connection until it
  closes.
- Don't run another query on the same connection inside the loop. It waits
  for the loop, which waits for it.
- A server error comes as a `message` event, and the loop throws a
  `ServerError` after the last event (unless `errors: 'report'`).

[`stream-to-csv.mjs`](https://github.com/rathboma/sybase-ase-node/blob/main/examples/stream-to-csv.mjs)
exports a table to a file with backpressure all the way through.

## Cancel and timeouts

You can stop any request with an `AbortSignal`, a timeout, the execution's
`cancel()`, or `conn.cancel()` for whatever is running. The driver tells the
server to stop, waits for it to confirm, then rejects the request with
`ECANCEL` or `ETIMEOUT`. The connection is ready for the next request.

```ts
const controller = new AbortController();
const report = conn.query('select ... from big_report', [], { signal: controller.signal });
stopButton.onclick = () => controller.abort();          // report rejects with ECANCEL

await conn.query('exec nightly_rollup', [], { timeoutMs: 30_000 });   // ETIMEOUT after 30 s

const conn2 = await connect({ ...options, requestTimeoutMs: 60_000 }); // default for every request
await conn.ping();                                      // is the server still there?
```

- There's no request timeout by default. A long report can run as long as
  it needs.
- `timeoutMs` measures the server: it starts when the request is sent, and
  doesn't count time spent queued behind other requests, or time a stream
  is paused waiting for your code. For a deadline on the whole thing, use
  `signal: AbortSignal.timeout(ms)`.
- Cancelling doesn't undo statements that already finished. Stopping a
  statement that changes data can make ASE roll back the whole transaction,
  so check `conn.inTransaction` afterwards.
- If the server doesn't confirm the cancel within `cancelTimeoutMs` (5 s),
  the connection is closed and the request fails with `ECANCEL_TIMEOUT`.
- TCP keepalive is on by default, so a connection to a server that has
  silently gone away closes instead of hanging.

## Stored procedures

`callProcedure()` calls a procedure by name. Pass an array for positional
parameters or an object for named ones. Mark output parameters with
`sql.Output(type)`:

```ts
const result = await conn.callProcedure('order_total', {
  order_id: 42,
  total: sql.Output(sql.Decimal(10, 2)),
});
result.returnStatus;          // the procedure's `return` value
result.outputParams.total;    // '199.90'
result.resultSets;            // anything it selected, as with query()

await conn.callProcedure('sp_help', ['users']);
```

- `sql.Output(type, value)` passes a value in as well.
- Leave a named parameter out (or `undefined`) to use its default. In an
  array, `undefined` is NULL.
- Named and output `numeric` or `decimal` parameters must have the
  procedure's own precision and scale, like `sql.Decimal(10, 2)`.
- An error inside the procedure rejects with a `ServerError` naming the
  procedure and line. Its `partial` has the return status and anything the
  procedure returned before the error.

You can also run `exec my_proc ...` with `query()`, but then you don't get
output parameters.

## Prepared statements

`prepare()` compiles a statement on the server once. Each run then sends only
the values. Use it for a statement you run many times:

```ts
await using insert = await conn.prepare('insert orders (customer, total) values (?, ?)');
for (const order of orders) {
  await insert.query([order.customer, order.total]);
}
// deallocated at the end of the scope, or call insert.close()

const byId = await conn.prepare('select * from orders where id = :id');
const { rows } = await byId.query({ id: 42 });
```

- `ps.query()` returns a result like `conn.query()`. `ps.execute()` streams
  like `conn.execute()`.
- `ps.parameters` has the type the server picked for each placeholder, and
  `ps.columns` the result's columns.
- ASE can only compile placeholders where it can tell their type: in a
  `WHERE` clause, an `UPDATE`'s `SET` and an `INSERT`'s `VALUES`. Anywhere
  else (`select ? as a`, `exec p ?`) the statement still works, but it runs
  like `query()` each time, and `ps.precompiled` is `false`.
- An untyped string for a numeric placeholder is sent as that type, so
  decimals don't need `{ type, value }` here.
- Tables the statement uses (temp tables too) must exist when you prepare
  it.
- A prepared statement belongs to its connection. It's deallocated by
  `close()`, when the connection closes, and when a pooled connection goes
  back to the pool.

## Inserting many rows

`executeMany()` runs one `insert`, `update` or `delete` for each row of
values, sending the rows together. It's several times faster than a loop of
`query()` calls, especially inside a transaction
([benchmarks](https://github.com/rathboma/sybase-ase-node/blob/main/docs/benchmarks.md#inserts)).

```ts
const result = await conn.executeMany('insert into people (id, name) values (?, ?)', [
  [1, 'Ann'],
  [2, 'Bob'],
  [3, null],
]);
result.rowCounts; // [1, 1, 1]
```

- Each row runs and commits on its own, like separate `query()` calls. Wrap
  the call in `conn.transaction()` if you want all or nothing.
- A row that breaks a constraint (a duplicate key, say) fails on its own
  and the rest still run. An error that aborts the batch (a conversion
  error) stops at that row.
- Either way the call rejects with a `ServerError`. Its `row` is the failed
  row's index and its `partial` has the counts. Pass `{ errors: 'report' }`
  to resolve instead, with the failures in `rowErrors`.
- Every row must use the same type for a parameter. Integers of different
  sizes and strings of different lengths are fine. Other mixes (a number in
  one row and a string in another) need an explicit `{ type, value }`.
- Large values aren't supported here: text, unitext and image parameters,
  and strings or buffers over 16 KB. Insert those rows with `query()`.
- On ASE 16.0 SP03 a NULL numeric in the first row of a request is sent as
  an int, to work around a server bug. If that parameter is part of an
  expression (`isnull(?, 1.25)`), give it a type or use `query()`.

ASE 15.7 has a bug that SAP's own jConnect driver hits too: an error that
aborts the batch, in the first row of a request, makes the server end the
session.

## Transactions

`transaction(fn)` begins a transaction, runs `fn`, and commits when `fn`
resolves. If `fn` throws, it rolls back and rethrows. Run the transaction's
queries through `tx`, and await them:

```ts
import { IsolationLevel } from 'sybase-ase-node';

const orderId = await conn.transaction(async (tx) => {
  await tx.query('insert orders (customer) values (?)', [42]);
  const { rows } = await tx.query('select convert(int, @@identity) as id');
  await tx.query('insert order_lines (order_id, sku) values (?, ?)', [rows[0].id, 'A-1']);
  return rows[0].id;
}, { isolationLevel: IsolationLevel.SERIALIZABLE }); // optional
```

- `tx.transaction()` nests with a savepoint, so a failure inside it only
  undoes its own part.
- Return to commit, throw to roll back. `tx.commit()` is refused.
- If the server rolls the transaction back by itself (a deadlock, say), ASE
  would run your remaining statements outside any transaction. `tx` refuses
  them with `ETRANSACTION` instead, and `transaction()` rejects rather than
  pretend it committed.
- `transaction()` refuses to start while another one is running on the
  connection, or while a transaction is already open.

To manage it by hand, use `beginTransaction()`, `commit()`, `rollback()`,
`savepoint(name)` and `rollback({ savepoint })`. These are ASE's own
`begin tran`, `commit tran`, `rollback tran` and `save tran`, and nest the
way ASE nests them.

`conn.inTransaction` tells you whether one is open, as the server reports
after every statement.

**Chained mode.** `session: { chained: true }` turns on ASE's chained mode,
which is what JDBC calls "autocommit off". Statements start a transaction by
themselves, and you end it with `commit()` or `rollback()`.

## Connection pool

`createPool()` takes the same options as `connect()` (except `signal` and
`newPassword`) plus its own. It opens
connections as they're needed, up to `max`:

```ts
import { createPool } from 'sybase-ase-node';

const pool = createPool({ host, user, password, database, max: 10 });

// One request, on whichever connection is free
const { rows } = await pool.query('select * from users where id = ?', [42]);

// A transaction
await pool.transaction(async (tx) => { /* ... */ });

// Several requests on one connection
await pool.withConnection(async (conn) => {
  await conn.query('create table #work (id int)'); // temp tables live on one connection
  try {
    // ...
  } finally {
    await conn.query('drop table #work');           // or the next user finds it there
  }
});

// Hold a connection, and give it back with release()
const conn = await pool.acquire();
try {
  for await (const row of conn.execute('select * from big_table').rows()) write(row);
} finally {
  await conn.release(); // not close(), which closes it for good
}
// or: await using conn = await pool.acquire(), given back at the end of the scope

pool.stats;      // { total, idle, busy, pending }
await pool.end(); // waits for work in flight, then closes everything
```

`pool.execute()`, `pool.callProcedure()` and `pool.executeMany()` work the
same way as `pool.query()`.

| Pool option | Default | What it does |
|---|---|---|
| `max` | `10` | most connections open at once |
| `min` | `0` | connections kept open even when idle |
| `acquireTimeoutMs` | `30000` | how long to wait for a free connection, then `EPOOL_TIMEOUT` |
| `idleTimeoutMs` | `30000` | how long an idle connection beyond `min` stays open |
| `maxLifetimeMs` | none | close connections older than this |
| `validate` | `'never'` | `'onAcquire'` pings an idle connection before handing it out |
| `onRelease` | `'rollback'` | how a connection is reset when it comes back: `'none'`, or a function to reset more |

**What gets reset.** When a connection goes back to the pool, an open
transaction is rolled back and a `use` is undone. The handle you had stops
working, so a stale reference can't touch the next user's work. Temp tables
and `set` options aren't reset (TDS 5.0 has no way to do that), so clean
those up yourself.

**Errors.** When the pool's own work on a connection fails where no caller
would see it, the pool closes that connection and emits `'connectionError'`.
It isn't `'error'`, so a pool with no listener won't crash your process. Log
it:

```ts
pool.on('connectionError', ({ error, phase }) => log.warn({ error, phase }, 'pool connection failed'));
```

`phase` is `connect`, `validate`, `reset`, `onRelease` or `idle`.

## Data types

Values come back exact by default:

| ASE type | JavaScript | With the `types` option |
|---|---|---|
| tinyint, smallint, int, unsigned smallint, unsigned int | `number` | |
| bigint, unsigned bigint | `bigint` | `bigint: 'string'` or `'number'` (loses precision past 2⁵³) |
| real, float | `number` | |
| numeric, decimal, money, smallmoney | `string`, like `'-123.4500'` | `decimal: 'number'` (loses precision) |
| bit | `boolean` | |
| char, varchar, nchar, nvarchar, text, unichar, univarchar, unitext, sysname | `string` | |
| binary, varbinary, image, timestamp | `Buffer` | |
| datetime | `'2026-10-12 13:14:15.996'` | `dateTime: 'date'` gives a `Date` |
| smalldatetime | `'2026-10-12 13:14:00'` | a `Date` |
| date | `'2026-10-12'` | a `Date` |
| time | `'13:14:15.996'` | a `Date` on 1900-01-01 |
| bigdatetime | `'2026-10-12 13:14:15.123456'` | a `Date`, to the millisecond |
| bigtime | `'13:14:15.123456'` | a `Date` on 1900-01-01, to the millisecond |
| NULL | `null` | |

Set `types` on the connection or per query:

```ts
const conn = await connect({ host, user, password, types: { dateTime: 'date' } });
await conn.query('select getdate()', [], { types: { bigint: 'string', decimal: 'number' } });
```

**Dates and time zones.** ASE stores dates without a time zone, so by
default you get the server's wall-clock time as a string. With
`dateTime: 'date'`, `timeZone: 'utc'` (the default) puts that time in the
`Date`'s UTC fields, and `timeZone: 'local'` in its local fields. `Date`
parameters are sent the same way, as a `bigdatetime`. A server older than
ASE 15.5 gets a `datetime`, rounded to 1/300 s.

**JSON.** `JSON.stringify` can't handle a `bigint`. Use `bigint: 'string'`
if your rows become JSON.

## Large text and binary values

`text`, `unitext` and `image` columns come back whole, as a `string` or
`Buffer`, like any other value. The driver sets `textsize` to 2 GB when it
connects (ASE's own default cuts them at 32 KB). Lower it with the
`textSize` option.

Parameters of any size work too: strings and buffers too big for a
`varchar` or `varbinary` are sent as large objects automatically.

There's no API to stream a single large value in pieces yet, and LOB
locators aren't supported.

## Errors

Every error from the server, the network or the driver is an `AseError`
with a `code`. Errors the server reports are a `ServerError` (a subclass),
with the server's own fields. Misusing the API (an unknown option, a query
that isn't a string) throws a plain `TypeError` or `RangeError`.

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

| Code | Meaning | The connection afterwards |
|---|---|---|
| `ESERVER` | the server reported an error (severity above 10) | usable, unless the server ended the session (severity 20 and up) |
| `ELOGIN` | the server refused the login (4002 wrong password, 4022 expired password) | never opened |
| `ECONNECT` | the TCP connection couldn't be opened | never opened |
| `ETLS` | the TLS handshake or options failed, or a TLS port was reached without `tls` | never opened, or closed |
| `ETIMEOUT` | a connect, request or pool timeout ran out | usable after a request timeout |
| `ECANCEL` | the request or connect was cancelled | usable after a request |
| `ECANCEL_TIMEOUT` | the server didn't confirm a cancel in time | closed |
| `ESOCKET` | the socket failed | closed |
| `ECLOSED` | the connection is closed | closed |
| `EPROTOCOL` | the server sent something the driver can't read | closed |
| `ECHARSET` | text couldn't be converted to or from the session's charset | usable, unless it was in a response |
| `EPARAM` | parameters that can't be sent | usable, nothing was sent |
| `ETRANSACTION` | `transaction()` couldn't commit as asked | usable, unless a rollback failed |
| `EPOOL_TIMEOUT` | no pooled connection came free within `acquireTimeoutMs` | |

Warnings and `print` output (severity 10 or less) never throw. They're in
`result.messages`, and in `message` events when streaming.

`instanceof` and `isAseError()` work across copies of the package (ESM and
CommonJS builds, or two versions in one `node_modules`).

### Expired passwords

An expired password fails the connect with `ELOGIN` and number 4022. ASE
still lets that login change its password, so ask for a new one and
connect again with `newPassword`:

```ts
try {
  conn = await connect(options);
} catch (error) {
  if (error instanceof ServerError && error.code === 'ELOGIN' && error.number === 4022) {
    conn = await connect({ ...options, newPassword: await askForNewPassword() });
  } else throw error;
}
```

The driver changes it with `sp_password`, which sends the new password as
SQL. That's plain text unless `tls` is on.

## TLS

ASE's SSL ports speak TLS from the first byte, so set `tls` when you connect
to one. `tls: true` uses Node's defaults. Otherwise pass options for
`tls.connect`:

```ts
import { readFileSync } from 'node:fs';

await connect({ host, port: 5443, user, password, tls: { ca: readFileSync('ca.pem') } });

// ASE certificates usually name the server (DB_TEST) rather than the host.
// When the certificate doesn't name the host you connect to, check that name:
await connect({ host: '10.0.0.5', port: 5443, user, password, tls: { ca, servername: 'DB_TEST' } });

// ASE 15.7 and 16.0 SP02 only speak TLS 1.0, which Node refuses by default:
await connect({ host, port: 5443, user, password,
  tls: { ca, minVersion: 'TLSv1', ciphers: 'DEFAULT@SECLEVEL=0' } });
```

- A failed handshake rejects with `ETLS`, and the message says what to try.
  So does connecting to a TLS port without `tls`.
- The password is still encrypted inside TLS.
- TLS works over the `socket` hook's stream too, for an SSH tunnel.
- `tls.secureContext` isn't accepted: the driver builds the context itself,
  because ASE needs an OpenSSL option set on it.

## Character sets

By default the driver asks for `utf8`, and the server converts from
whatever charset it stores text in. Every character arrives intact and you
don't need to do anything. `conn.charset` tells you what the session uses.

Characters the server's own charset can't hold are only stored intact in
`unichar`, `univarchar` and `unitext` columns.

To use another client charset (`iso_1`, `cp850`, `sjis`...), set `charset`.
If the server refuses it, the session falls back to the server's charset.

- Single-byte charsets are built in, using ASE's own conversion tables.
- Multi-byte charsets (`sjis`, `eucjis`, `big5`...) need the optional
  [`iconv-lite`](https://www.npmjs.com/package/iconv-lite) package:
  `npm install iconv-lite`.
- Or pass a `codec` to decide yourself how text is encoded:

```ts
import iconv from 'iconv-lite';
import { connect, iconvLiteCodecs } from 'sybase-ase-node';

// A bundled app, where the driver can't load iconv-lite by itself:
await connect({ host, user, password, charset: 'sjis', codec: iconvLiteCodecs(iconv) });

// An iso_1 server whose applications stored Windows-1252 text:
const cp1252 = { encode: (s) => iconv.encode(s, 'cp1252'), decode: (b) => iconv.decode(b, 'cp1252') };
await connect({ host, user, password, charset: 'iso_1', codec: (cs) => (cs === 'iso_1' ? cp1252 : undefined) });
```

Without a codec for the charset, `connect()` rejects with `ECHARSET` before
anything is sent. A query with text the session charset can't hold rejects
with `ECHARSET` too.

## ASE gotchas

Things that surprise people coming from other databases. Each was checked on
ASE 16.0 SP03 and 15.7.

- **`;` doesn't separate statements.** `select 1; select 2` fails with error
  102. Use whitespace or a newline. `go` is an isql command, not SQL, so
  split scripts on it yourself.
- **Pagination.** There's `select top 10 ...`, and from ASE 16.0 SP02 PL05
  `... order by x rows limit 10 offset 20`. `offset ... fetch`, a bare
  `limit` and `row_number() over` don't work. See
  [Paging a table](#paging-a-table).
- **An empty string comes back as one space.** ASE stores `''` in a
  `varchar` as `' '`. Trim it, or store NULL, if that matters to you.
- **No `RETURNING` or `OUTPUT`.** Read the new identity with
  `select @@identity` on the same connection. It's a `numeric`, so it comes
  back as a string; `select convert(int, @@identity)` gives a number.
- **Strings don't convert to numbers.** A string parameter compared with or
  stored in a numeric column fails with error 257. Send a number, or the
  string with its type (`sql.Decimal(10, 2)`).
- **No multi-row `values`.** `insert t values (1), (2)` fails. Use
  `executeMany()`, or `insert ... select`.
- **`print` output is a message**, in `result.messages`, not a result set.
- **`create procedure` and `create trigger` take the rest of the batch as
  their body.** Send each in a `query()` of its own.
- **A `not null` `char(n)` comes back padded with spaces.** A nullable one
  doesn't, because ASE stores it as a `varchar`, and a nullable `binary(n)`
  loses its trailing zeros. `padFixedLength: true` pads both, as jConnect
  does.
- **Quoted identifiers are on**, so `"Order Date"` is a column name and
  strings take single quotes. `[Order Date]` works too.
- **`= NULL` matches NULLs**, because `ansinull` is off (ASE's default).
  SAP's ODBC driver turns `ansinull` on and quoted identifiers off, so SQL
  written for an ODBC tool can behave differently here. To match it, set
  `session: { ansiNull: true, quotedIdentifier: false }`.

## Paging a table

ASE has no paging syntax that works on every version:

- **`rows limit n offset m`** works from ASE 16.0 SP02 PL05. Older servers
  reject it with error 156, and `@@version` doesn't always show the patch
  level, so try it once per connection and remember the answer.
- **`select top N`** works everywhere, but N must be a literal number, and
  `top` can't skip rows. For a page, ask for `top (offset + limit)` and drop
  the first `offset` rows. Stream with `execute()` for deep pages.
- **Keyset paging** (`where id > @lastId order by id` with `top`) is the
  fastest on big tables with a unique key.
- **`set rowcount n`** works, but lasts for the rest of the session. Reset
  it with `set rowcount 0`, or a pooled connection will cut short the next
  user's query too.

```ts
import { ServerError } from 'sybase-ase-node';

const noRowsLimit = new WeakSet(); // connections whose server lacks `rows limit`

// `from` and `orderBy` go into the SQL text: only pass names you trust, never user input.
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
  const top = Number(offset) + Number(limit); // top only takes a literal
  return (await conn.query(`select top ${top} * from ${from} order by ${orderBy}`)).rows.slice(offset);
}
```

## Debugging

The `debug` option sees every packet, token and state change. To record a
session to a file:

```ts
import { connect } from 'sybase-ase-node';
import { captureTraffic } from 'sybase-ase-node/debug';

const capture = captureTraffic('session.jsonl');
const conn = await connect({ host, user, password, debug: capture.hook() });
await conn.query('select 1');
await conn.close();
await capture.close();
```

In a clone of this repository, `node tools/capture-dump.mjs session.jsonl`
prints it message by message. The recording includes the login, so keep it
private, and attach it to a bug report only if you're sure it's safe to
share.

**Tracing.** APM tools can subscribe to the `sybase-ase-node:query`
[diagnostics_channel](https://nodejs.org/api/diagnostics_channel.html)
tracing channel. It traces every `query()`, `callProcedure()`,
`executeMany()` and prepared statement run, but not `execute()`.

## Examples

[`examples/`](https://github.com/rathboma/sybase-ase-node/tree/main/examples)
has runnable scripts. CI runs them against a real server.

| Script | Shows |
|---|---|
| [`basic-query.mjs`](https://github.com/rathboma/sybase-ase-node/blob/main/examples/basic-query.mjs) | connecting, parameters, `executeMany()`, several result sets, messages, `@@identity` |
| [`stream-to-csv.mjs`](https://github.com/rathboma/sybase-ase-node/blob/main/examples/stream-to-csv.mjs) | streaming to a file with backpressure |
| [`stored-procedure.mjs`](https://github.com/rathboma/sybase-ase-node/blob/main/examples/stored-procedure.mjs) | output parameters, return status, errors in a procedure |
| [`transaction.mjs`](https://github.com/rathboma/sybase-ase-node/blob/main/examples/transaction.mjs) | commit, rollback, savepoints |
| [`pool.mjs`](https://github.com/rathboma/sybase-ase-node/blob/main/examples/pool.mjs) | pooled queries, a held connection, a pooled transaction |
| [`catalog.mjs`](https://github.com/rathboma/sybase-ase-node/blob/main/examples/catalog.mjs) | what a database GUI reads: databases, tables, columns, indexes, keys, procedures and their source |

`catalog.mjs` without a table name, and `stored-procedure.mjs`, create and
drop demo objects in `ASE_DATABASE`. To run one against your own server, from a clone (`npm ci && npm run build`
first):

```sh
ASE_HOST=db.example.com ASE_USER=me ASE_PASSWORD=... ASE_DATABASE=mydb node examples/catalog.mjs my_table
```

## What's not supported yet

- Bulk copy (`bcp` / `insert bulk`)
- The TDS cursor API (SQL `declare cursor` and `fetch` work; for big results, stream with `execute()`)
- LOB locators, and streaming a single large value
- Kerberos and other single sign-on logins (LDAP and PAM logins work, since
  the server handles them)
- HA failover and login redirection

These are tracked in [#48](https://github.com/rathboma/sybase-ase-node/issues/48).

## API reference

The [API reference](https://rathboma.github.io/sybase-ase-node/) documents
every export, option and event. The
[changelog](https://github.com/rathboma/sybase-ase-node/blob/main/CHANGELOG.md)
lists what changed in each release.

## Contributing

Bug reports and pull requests are welcome on
[GitHub](https://github.com/rathboma/sybase-ase-node/issues).
[`docs/DEVELOPMENT.md`](https://github.com/rathboma/sybase-ase-node/blob/main/docs/DEVELOPMENT.md)
covers building, testing and the design docs.

## License

[Apache-2.0](https://github.com/rathboma/sybase-ase-node/blob/main/LICENSE)
