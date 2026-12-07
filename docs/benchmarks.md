# Benchmarks

How fast the driver decodes rows, next to SAP's jConnect on the same
machine, and how to measure it again. The code is in [`bench/`](../bench/).

```sh
npm run bench                       # every case; the live ones skip without a server or jConnect
node bench/run.ts parser            # one case: parser, lob, replay, live, jconnect
node bench/run.ts --runs 10 --warmups 3 --packet-size 4096 --json out.json
```

## What is measured

Every case reads the same million rows: `select id, label, created, amount
from bench_rows_v2`, an `int`, a `varchar` of 5 to 31 characters, a
`datetime` with milliseconds on a different day from one row to the next,
and a `numeric(12,2)` (`bench/config.ts`, which also
creates the table, in about 6 s, the first time a live case runs).

| case | what runs | what it isolates |
|---|---|---|
| `parser` | `PacketReader` and `TokenStreamParser` alone, over the recorded response pushed in 64 KiB chunks as a socket hands them over; counts the ROW tokens | the protocol layer and the value decoders. **The number to compare between PRs.** |
| `lob` | the same parser over one synthetic row of an `int` and four 4 MiB LOBs (`text`, `text`, `image`, `image`) in 2048-byte packets (`bench/fixture.ts`) | a row spread over some 8000 packets: it should cost what its bytes do (#90) |
| `replay object` / `replay array` | the whole driver: `connect()`, then `for await` over `conn.execute()`, the recorded response served through the `socket` hook | the session, events and row objects on top, with no network or server |
| `live object` / `live array` | the same against the server | end to end |
| `jconnect` | jConnect 16.0 (`jconn4.jar`) running the live query, `getObject()` on every value (`bench/jconnect/Bench.java`) | the reference |

The recorded response is built from a real one: `bench/fixtures/rows-1000.jsonl`
is our driver's session running the same query with `top 1000` against ASE
16.0 (`npm run bench:record` records it again; do that when the login or
setup changes). `bench/fixture.ts` repeats its ROW tokens to a million rows,
after its ROWFMT2 and before its DONE (count patched), and cuts the payload
into packets of the size the server chose (2048).

Each case runs twice untimed (JIT warm-up), then five times timed; the
tables give the median. The JVM gets the same warm-up runs on one connection.

Things to know when reading the numbers:

- Both drivers get 2048-byte packets from the server by default (a capture
  of jConnect's login shows it); jConnect's session is `iso_1` and
  big-endian, ours `utf8` and little-endian (the data is ASCII, so the
  server converts nothing of note). The parser case times little-endian
  reads only.
- The dates are scattered on purpose: the driver keeps the last date it
  formatted, which a table of rows sharing their day hits every time. On
  such data (an earlier version of the table, 1440 rows a day) the parser
  read about 1.8 M rows/s.
- The live cases vary by about ±10 % from one run to the next on this
  machine; compare medians over several runs, or the parser case, which is
  steadier.
- Our rows are fully decoded JavaScript values: strings for `numeric` and
  `datetime` by default (D33). jConnect's `getObject()` builds an `Integer`,
  `String`, `Timestamp` and `BigDecimal` per row.
- The live cases also time the server reading the table, the same for both:
  the gap between `replay` and `live` is the server and the loopback.

## Results

Intel Xeon @ 2.10GHz (cloud VM), 4 cores, 16 GiB, Linux, Node 22.23.5,
OpenJDK 21.0.13, ASE 16.0 SP03 in Docker on the same machine; 2026-11-28.

| case | median ms | rows/s |
|---|---:|---:|
| parser | 676 | 1,480,000 |
| replay object | 1068 | 937,000 |
| replay array | 932 | 1,073,000 |
| live object | 1391 | 719,000 |
| live array | 1228 | 814,000 |
| **jconnect** | 1074 | **931,000** |

Over three runs of the live cases: live object 719,000-789,000 rows/s, live
array 814,000-862,000, jConnect 859,000-972,000 (at packet sizes 2048 and
4096, `--packet-size 4096` asking both drivers; a bigger packet changes
little on loopback).

So end to end the driver reads at roughly 80-90 % of jConnect's speed in
object mode and 90-95 % in array mode. The parser alone outruns both, so
what's left is in the session layer (below).

### Before and after the M6.4 fixes

The same machine, data and settings, `origin/main` before the hot-spot fixes:

| case | before (rows/s) | after (rows/s) |
|---|---:|---:|
| parser | 1,051,000 | 1,480,000 |
| replay object | 718,000 | 937,000 |
| replay array | 761,000 | 1,073,000 |
| live object | 650,000 | 719,000-789,000 |
| live array | 653,000 | 814,000-862,000 |

What the profile (`node --cpu-prof bench/run.ts parser`) showed, and the fix:

- **Per-value lookups** (18 % of the parser's time in `readValue`): every
  value looked its datatype up in three `Map`s (decoder, layout, fixed
  length). Now a 256-entry table of readers, each one framing and decoding
  its datatype, is built once (`src/types/values.ts`); the ROW decoder
  fills a preallocated array instead of `map()` with a closure.
- **datetime strings** (about 30 %): two- and three-digit fields go through
  lookup tables instead of `padStart`, and the last date formatted is kept,
  as a result's rows often share their day (`src/types/datetime.ts`; it
  doesn't help this benchmark's scattered dates, see above).
- **numeric magnitudes**: built a byte at a time as a `bigint`. A magnitude
  of up to 6 bytes (precision 14 and under) is now read as one exact number
  (`ByteReader.uintBE`), and longer ones six bytes at a time.
- **array rows** reuse the ROW token's array when no column is hidden,
  instead of copying it.

What's left in the parser's profile is flat: the token loop's mark/commit
(about 11 %), `Buffer.toString` for the text (about 10 %), datetime
formatting, then GC. The session adds about 40 % on top (an event and an
iteration step per row in `for await`, the row object). `Buffer.concat` isn't
on the receive path: `ByteReader` reads across chunks in place.

### Rows of big LOBs (#90)

ROW tokens have no length, so the parser used to decode a row from its
first byte again for every packet that brought more of it: every LOB
already complete was turned into a string or a `Buffer` again, quadratic in
the row's size. Now a try that runs out of bytes notes how many it lacked,
and the parser waits for them, then walks the row's framing (lengths only,
`skipValue`) before it decodes the row once (ARCHITECTURE "Token stream
parser").

Same machine as above, 2026-12-07, Node 22.23.5:

| case | before | after |
|---|---:|---:|
| lob (parser, 4 × 4 MiB in one row) | 35,565 ms | 12 ms |
| live `select a, b, c, d` (ASE 16.0, 4 × 4 MiB, issue's script) | 38,780 ms | 209 ms |
| parser (median of 5) | 569 ms | 496-571 ms |

## Inserts

`npm run bench:inserts` (`bench/inserts.ts`) inserts 10,000 rows of an
`int` (the primary key), a `varchar` of 5 to 31 characters, a `datetime` and
a `numeric(12,2)` into an empty table, one run after another (the table is
truncated before each), one warm-up and three timed runs, the median shown:

| case | what runs |
|---|---|
| `query() loop` | `await conn.query(insert, row)` per row: a request and a round trip each |
| `executeMany` | `conn.executeMany(insert, rows)`: batched parameter rows, a request per network packet (03 §2.4) |
| `…, one transaction` | the same inside `conn.transaction()` |
| `jconnect executeBatch` | jConnect's `addBatch()` + `executeBatch()` (`bench/jconnect/Inserts.java`), which sends the same batched rows; `JCONNECT_JAR`, skipped without one |

There is no prepared-statement case yet: `prepare()` is M9.1 (#42).

### Results

The same machine as above, 2026-12-04. jConnect is 7.0 (the `jconn4.jar`
of the 15.7 image), against both servers. Packets of 2048 bytes, so a
request of `executeMany` carries about 40 of these rows.

| case | ASE 16.0 SP03 ms | rows/s | ASE 15.7 ESD#1 ms | rows/s |
|---|---:|---:|---:|---:|
| query() loop | 6346 | 1,580 | 7073 | 1,410 |
| query() loop, one transaction | 1579 | 6,330 | 2026 | 4,940 |
| executeMany | 1892 | 5,290 | 2248 | 4,450 |
| **executeMany, one transaction** | **312** | **32,100** | **301** | **33,300** |
| jconnect executeBatch | 1703 | 5,870 | 2051 | 4,880 |

- In autocommit every row is its own transaction, and the server writes
  its log at each commit: that, not the round trip, is most of the time,
  and it varies a lot (the three `executeMany` runs on 15.7 took 2.2 to 3.9
  s, the `query()` loop's 6.1 to 8.1 s). Batching alone is 3-4 times faster
  than the loop; in one transaction, 20 times faster than the loop in
  autocommit and 5-6 times faster than the loop in the same transaction.
- A request per packet (03 §2.4, D47) costs a round trip per 40 rows here.
  Requests of 1 MiB, before that was found unsafe on 15.7, did the
  transaction case in 228 ms (16.0) and 166 ms (15.7). A bigger packet
  gets some of it back: `packetSize: 4096` (this server's most, `max
  network packet size`) did it in about 245 ms on 16.0, against 290 ms at
  2048.
- jConnect sends the same request, and lands near `executeMany` in
  autocommit, within the noise of the log writes.
