// Row-decoding benchmarks (docs/benchmarks.md). `npm run bench`, or
//
//   node bench/run.ts [parser] [lob] [replay] [live] [jconnect] [--runs N] [--warmups N]
//                     [--packet-size N] [--json FILE]
//
// Every case reads the same million rows of int, varchar, datetime and
// numeric (bench/config.ts):
//
// - parser: the packet reader and token parser alone, over the recorded
//   response (bench/fixture.ts) pushed in 64 KiB chunks as a socket hands
//   them over. No session, no events: what future PRs compare.
// - replay: the whole driver, `conn.execute()` read with `for await`, the
//   recorded response served through the `socket` hook. No network, no
//   server.
// - live: the same against the server (ASE_HOST etc., the docker defaults
//   otherwise), end to end.
// - jconnect: SAP's jConnect running the live query on the same machine
//   (bench/jconnect/Bench.java), every value fetched with getObject().
//
// `--packet-size` is what the live cases ask for, ours and jConnect's (the
// server's default otherwise). With no case named, all run; the live ones are skipped when the server
// or jConnect can't be reached. Each case runs `warmups` times untimed,
// then `runs` times timed; the table gives the median and the best.

import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { cpus, totalmem, type } from 'node:os';
import { dirname, join } from 'node:path';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { type Connection, connect, type RowMode } from '../src/index.ts';
import { PacketReader } from '../src/protocol/packet-reader.ts';
import { TOKEN_DECODERS } from '../src/protocol/tokens/decoders.ts';
import {
  createParseContext,
  TokenStreamParser,
} from '../src/protocol/tokens/token-stream-parser.ts';
import { benchServer, ensureBenchTable, FIXTURE, QUERY, TABLE_ROWS } from './config.ts';
import { type BenchFixture, LOB_SIZE, loadBenchFixture, multiLobStream } from './fixture.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/** What a socket hands over at a time, at most. */
const CHUNK = 64 * 1024;

interface Run {
  readonly rows: number;
  readonly ms: number;
}

interface CaseResult {
  readonly name: string;
  readonly detail: string;
  readonly runs?: readonly Run[];
  readonly skipped?: string;
  /** Rows each run reads: the million, unless said otherwise. */
  readonly rows?: number;
}

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    runs: { type: 'string', default: '5' },
    warmups: { type: 'string', default: '2' },
    json: { type: 'string' },
    'packet-size': { type: 'string' },
  },
});
const RUNS = Number(flags.runs);
const WARMUPS = Number(flags.warmups);
if (!(Number.isInteger(RUNS) && RUNS > 0 && Number.isInteger(WARMUPS) && WARMUPS >= 0)) {
  throw new Error('--runs takes a whole number above 0, --warmups one of 0 or more');
}
/** The packet size the live cases ask for, ours and jConnect's; the server's default otherwise. */
const PACKET_SIZE = flags['packet-size'] === undefined ? undefined : Number(flags['packet-size']);
const KINDS = ['parser', 'lob', 'replay', 'live', 'jconnect'] as const;
type Kind = (typeof KINDS)[number];
for (const name of positionals) {
  if (!KINDS.includes(name as Kind)) throw new Error(`unknown case ${name}: one of ${KINDS}`);
}
const wanted = (kind: Kind): boolean => positionals.length === 0 || positionals.includes(kind);

async function timeRuns(
  run: () => Promise<number> | number,
  expected: number = TABLE_ROWS,
): Promise<Run[]> {
  const runs: Run[] = [];
  for (let i = 0; i < WARMUPS + RUNS; i++) {
    const start = process.hrtime.bigint();
    const rows = await run();
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    if (rows !== expected) throw new Error(`read ${rows} rows, expected ${expected}`);
    if (i >= WARMUPS) runs.push({ rows, ms });
  }
  return runs;
}

/** The parser case: packets → tokens, counting the ROWs. */
function parseAll(stream: Buffer): number {
  const packets = new PacketReader();
  const parser = new TokenStreamParser({
    decoders: TOKEN_DECODERS,
    context: createParseContext('le'),
  });
  let rows = 0;
  for (let at = 0; at < stream.length; at += CHUNK) {
    packets.push(stream.subarray(at, at + CHUNK));
    for (let packet = packets.next(); packet !== undefined; packet = packets.next()) {
      parser.push(packet.payload);
      for (let token = parser.next(); token !== undefined; token = parser.next()) {
        if (token.type === 'ROW') rows++;
      }
      if (packet.eom) parser.endMessage();
    }
  }
  return rows;
}

/**
 * A server that answers the session's messages with the recorded
 * responses, and every request after the login and setup with the
 * million rows, handed over in 64 KiB chunks as the driver reads them.
 */
function replaySocket(fixture: BenchFixture): Duplex {
  const responses = fixture.responses.map((packets, i) =>
    i === fixture.queryIndex ? fixture.stream : Buffer.concat(packets),
  );
  const reader = new PacketReader();
  let messages = 0;
  /** The first byte of the message being received. */
  let first: number | undefined;
  const pending: Buffer[] = [];
  let stream: Duplex;
  const fill = (): void => {
    while (pending.length > 0) {
      if (!stream.push(pending.shift())) return;
    }
  };
  stream = new Duplex({
    read: fill,
    write(chunk: Buffer, _encoding, callback) {
      reader.push(chunk);
      for (let packet = reader.next(); packet !== undefined; packet = reader.next()) {
        first ??= packet.payload[0] ?? -1;
        if (!packet.eom) continue;
        const token = first;
        first = undefined;
        const index = messages++;
        // The login record has no token byte; the setup after it must be the recording's.
        if (index > 0 && index < fixture.queryIndex && token !== fixture.requests[index]) {
          callback(
            new Error(
              `the driver's setup differs from ${FIXTURE}'s: run npm run bench:record against a server`,
            ),
          );
          return;
        }
        // LOGOUT: the recorded answer, then the server hangs up.
        const logout = token === 0x71;
        const last = fixture.responses.length - 1;
        const response = logout ? last : index < fixture.queryIndex ? index : fixture.queryIndex;
        const bytes = responses[response] as Buffer;
        for (let at = 0; at < bytes.length; at += CHUNK)
          pending.push(bytes.subarray(at, at + CHUNK));
        setImmediate(() => {
          fill();
          if (logout) stream.push(null);
        });
      }
      callback();
    },
  });
  return stream;
}

async function readAll(conn: Connection, rowMode: RowMode): Promise<number> {
  let rows = 0;
  for await (const event of conn.execute(QUERY, [], { rowMode })) {
    if (event.kind === 'row') rows++;
  }
  return rows;
}

function machine(): string {
  const cpu = cpus()[0]?.model ?? 'unknown CPU';
  return `${cpu}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GiB, ${type()}, Node ${process.version}`;
}

async function runJConnect(server: ReturnType<typeof benchServer>): Promise<CaseResult> {
  const name = 'jconnect';
  const jar = process.env.JCONNECT_JAR || join(ROOT, '.cache/jars/jconn4.jar');
  if (!existsSync(jar)) {
    return { name, detail: '', skipped: `no jConnect at ${jar} (tools/dev-setup.sh --jconnect)` };
  }
  const args = [
    '-cp',
    jar,
    join(ROOT, 'bench/jconnect/Bench.java'),
    server.host,
    String(server.port),
    String(WARMUPS),
    String(RUNS),
    QUERY,
  ];
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      'java',
      args,
      {
        env: {
          ...process.env,
          ASE_USER: server.user,
          ASE_PASSWORD: server.password,
          ASE_DATABASE: server.database,
          JDBC_PROPS: PACKET_SIZE === undefined ? '' : `PACKETSIZE=${PACKET_SIZE}`,
        },
        maxBuffer: 1 << 24,
      },
      (error, out, err) => (error ? reject(new Error(`${error.message}\n${err}`)) : resolve(out)),
    );
  });
  const line = stdout.split('\n').find((l) => l.startsWith('{'));
  if (line === undefined) throw new Error(`jConnect printed no result: ${stdout}`);
  const result = JSON.parse(line) as { packetSize: string; runs: Run[] };
  return {
    name,
    detail: `getObject() on every value, packet size ${result.packetSize}`,
    runs: result.runs,
  };
}

async function main(): Promise<void> {
  const results: CaseResult[] = [];
  if (wanted('parser') || wanted('replay')) {
    const fixture = loadBenchFixture();
    const mb = (fixture.stream.length / 2 ** 20).toFixed(1);
    if (wanted('parser')) {
      results.push({
        name: 'parser',
        detail: `${mb} MiB in ${fixture.packetSize}-byte packets, 64 KiB chunks`,
        runs: await timeRuns(() => parseAll(fixture.stream)),
      });
    }
    if (wanted('replay')) {
      const conn = await connect({
        ...benchServer(),
        socket: () => Promise.resolve(replaySocket(fixture)),
      });
      for (const rowMode of ['object', 'array'] as const) {
        results.push({
          name: `replay ${rowMode}`,
          detail: `execute(), rowMode ${rowMode}, no network`,
          runs: await timeRuns(() => readAll(conn, rowMode)),
        });
      }
      await conn.close();
    }
  }
  if (wanted('lob')) {
    const stream = multiLobStream();
    results.push({
      name: 'lob',
      detail: `1 row of 4 × ${LOB_SIZE / 2 ** 20} MiB LOBs in 2048-byte packets, 64 KiB chunks`,
      runs: await timeRuns(() => parseAll(stream), 1),
      rows: 1,
    });
  }
  if (wanted('live') || wanted('jconnect')) {
    const server = benchServer();
    let conn: Connection | undefined;
    let unreachable: string | undefined;
    try {
      conn = await connect({ ...server, connectTimeoutMs: 5000, packetSize: PACKET_SIZE });
      await ensureBenchTable(conn);
    } catch (error) {
      unreachable = `no server at ${server.host}:${server.port}: ${(error as Error).message}`;
    }
    if (wanted('live')) {
      for (const rowMode of ['object', 'array'] as const) {
        const name = `live ${rowMode}`;
        if (conn === undefined) results.push({ name, detail: '', skipped: unreachable ?? '' });
        else {
          const c = conn;
          results.push({
            name,
            detail: `execute(), rowMode ${rowMode}, packet size ${c.packetSize}`,
            runs: await timeRuns(() => readAll(c, rowMode)),
          });
        }
      }
    }
    await conn?.close();
    if (wanted('jconnect')) {
      results.push(
        unreachable === undefined
          ? await runJConnect(server)
          : { name: 'jconnect', detail: '', skipped: unreachable },
      );
    }
  }

  console.log(`\n${machine()}; ${WARMUPS} warmups, ${RUNS} runs of ${TABLE_ROWS} rows\n`);
  console.log('| case | median ms | rows/s (median) | best ms | detail |');
  console.log('|---|---:|---:|---:|---|');
  for (const result of results) {
    if (result.runs === undefined) {
      console.log(`| ${result.name} | | | | skipped: ${result.skipped} |`);
      continue;
    }
    const sorted = result.runs.map((r) => r.ms).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
    const rate = Math.round(((result.rows ?? TABLE_ROWS) / median) * 1000).toLocaleString('en-US');
    console.log(
      `| ${result.name} | ${median.toFixed(0)} | ${rate} | ${(sorted[0] ?? 0).toFixed(0)} | ${result.detail} |`,
    );
  }
  if (flags.json !== undefined) {
    writeFileSync(flags.json, `${JSON.stringify({ machine: machine(), results }, null, 2)}\n`);
  }
}

await main();
