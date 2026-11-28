# Benchmarks

How fast the driver decodes rows, next to SAP's jConnect on the same
machine, and how to measure it again. The code is in [`bench/`](../bench/).

```sh
npm run bench                       # every case; the live ones skip without a server or jConnect
node bench/run.ts parser            # one case: parser, replay, live, jconnect
node bench/run.ts --runs 10 --warmups 3 --packet-size 4096 --json out.json
```

## What is measured

Every case reads the same million rows: `select id, label, created, amount
from bench_rows`, an `int`, a `varchar` of 5 to 31 characters, a `datetime`
with milliseconds and a `numeric(12,2)` (`bench/config.ts`, which also
creates the table, in about 6 s, the first time a live case runs).

| case | what runs | what it isolates |
|---|---|---|
| `parser` | `PacketReader` and `TokenStreamParser` alone, over the recorded response pushed in 64 KiB chunks as a socket hands them over; counts the ROW tokens | the protocol layer and the value decoders. **The number to compare between PRs.** |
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

- Both drivers get 2048-byte packets from the server by default; jConnect's
  session charset is `iso_1` and ours `utf8` (the data is ASCII, so the
  server converts nothing of note).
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
| parser | 570 | 1,754,000 |
| replay object | 960 | 1,041,000 |
| replay array | 825 | 1,212,000 |
| live object | 1183 | 845,000 |
| live array | 1116 | 896,000 |
| **jconnect** | 1126 | **888,000** |

At a packet size of 4096 (`--packet-size 4096`, asked for by both): live
object 840,000 rows/s, live array 891,000, jConnect 899,000. A bigger packet
changes little on loopback.

So end to end the driver reads about as fast as jConnect: within 5 % in
object mode, level in array mode.

### Before and after the M6.4 fixes

The same machine and settings, before the hot-spot fixes below:

| case | before (rows/s) | after (rows/s) |
|---|---:|---:|
| parser | 1,162,000 | 1,754,000 |
| replay object | 721,000 | 1,041,000 |
| replay array | 775,000 | 1,212,000 |
| live object | 570,000 | 845,000 |
| live array | 640,000 | 896,000 |

What the profile (`node --cpu-prof bench/run.ts parser`) showed, and the fix:

- **Per-value lookups** (18 % of the parser's time in `readValue`): every
  value looked its datatype up in three `Map`s (decoder, layout, fixed
  length). Now a 256-entry table of readers, each one framing and decoding
  its datatype, is built once (`src/types/values.ts`); the ROW decoder
  fills a preallocated array instead of `map()` with a closure.
- **datetime strings** (about 30 %): two- and three-digit fields go through
  lookup tables instead of `padStart`, and the last date formatted is kept,
  as a result's rows often share their day (`src/types/datetime.ts`).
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
