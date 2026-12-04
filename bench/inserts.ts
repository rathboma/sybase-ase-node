// Insert benchmark (docs/benchmarks.md "Inserts"): 10 000 rows into an
// empty table, one way after another, against the server. `npm run
// bench:inserts`, or
//
//   node bench/inserts.ts [--rows N] [--runs N] [--warmups N] [--json FILE]
//
// - query loop: `await conn.query(insert, row)` per row, each its own
//   request and round trip.
// - executeMany: `conn.executeMany(insert, rows)`, batched parameter rows
//   (LANGUAGE status 0x05, 03 §2.4): a request per network packet.
// - each again in one transaction: in autocommit ASE writes the log at
//   every statement's commit, which can cost more than the round trip.
// - jconnect: SAP's jConnect `PreparedStatement.addBatch()` and
//   `executeBatch()` (bench/jconnect/Inserts.java), which sends the same
//   batched parameter rows (LIVE); skipped without a jar.
//
// No prepared-statement case yet: `prepare()` is M9.1 (#42).
//
// The server and login are the integration tests' (bench/config.ts). The
// table is truncated before each run, so every run starts from empty.

import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { cpus, totalmem, type } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { type Connection, connect } from '../src/index.ts';
import { benchServer } from './config.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TABLE = 'bench_inserts_v1';
const INSERT = `insert ${TABLE} (id, label, created, amount) values (?, ?, ?, ?)`;

const { values: flags } = parseArgs({
  options: {
    rows: { type: 'string', default: '10000' },
    runs: { type: 'string', default: '3' },
    warmups: { type: 'string', default: '1' },
    json: { type: 'string' },
  },
});
const ROWS = Number(flags.rows);
const RUNS = Number(flags.runs);
const WARMUPS = Number(flags.warmups);

interface CaseResult {
  readonly name: string;
  readonly ms?: readonly number[];
  readonly skipped?: string;
}

/** The rows every case inserts: an int, a varchar, a datetime and a numeric(12,2). */
function rows(): unknown[][] {
  return Array.from({ length: ROWS }, (_, i) => [
    i,
    `label ${i}`.padEnd(5 + (i % 27), '*'),
    new Date(Date.UTC(2026, 0, 1 + (i % 365), i % 24, i % 60, i % 60, i % 1000)),
    ((i * 37) % 100000) + (i % 100) / 100,
  ]);
}

async function count(conn: Connection): Promise<number> {
  const result = await conn.query<{ n: number }>(`select count(*) as n from ${TABLE}`);
  return result.rows[0]?.n ?? -1;
}

async function time(conn: Connection, run: () => Promise<void>): Promise<number[]> {
  const ms: number[] = [];
  for (let i = 0; i < WARMUPS + RUNS; i++) {
    await conn.query(`truncate table ${TABLE}`);
    const start = process.hrtime.bigint();
    await run();
    const took = Number(process.hrtime.bigint() - start) / 1e6;
    const n = await count(conn);
    if (n !== ROWS) throw new Error(`inserted ${n} rows, expected ${ROWS}`);
    if (i >= WARMUPS) ms.push(took);
  }
  return ms;
}

async function runJConnect(server: ReturnType<typeof benchServer>): Promise<CaseResult> {
  const name = 'jconnect executeBatch';
  const jar = process.env.JCONNECT_JAR || join(ROOT, '.cache/jars/jconn4.jar');
  if (!existsSync(jar)) return { name, skipped: `no jConnect at ${jar}` };
  const args = [
    '-cp',
    jar,
    join(ROOT, 'bench/jconnect/Inserts.java'),
    server.host,
    String(server.port),
    TABLE,
    String(ROWS),
    String(WARMUPS),
    String(RUNS),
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
        },
      },
      (error, out, err) => (error ? reject(new Error(`${error.message}\n${err}`)) : resolve(out)),
    );
  });
  const line = stdout.split('\n').find((l) => l.startsWith('{'));
  if (line === undefined) throw new Error(`jConnect printed no result: ${stdout}`);
  return { name, ms: (JSON.parse(line) as { ms: number[] }).ms };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] as number;
}

async function main(): Promise<void> {
  const server = benchServer();
  const conn = await connect(server);
  const version = (await conn.query<{ v: string }>('select @@version as v')).rows[0]?.v ?? '';
  await conn.query(`if object_id('${TABLE}') is not null drop table ${TABLE}`);
  await conn.query(
    `create table ${TABLE} (id int not null primary key, label varchar(40) not null,
       created datetime not null, amount numeric(12,2) not null)`,
  );
  const data = rows();
  const loop = async (): Promise<void> => {
    for (const row of data) await conn.query(INSERT, row);
  };
  const many = async (): Promise<void> => {
    await conn.executeMany(INSERT, data);
  };
  const results: CaseResult[] = [
    { name: 'query() loop', ms: await time(conn, loop) },
    { name: 'query() loop, one transaction', ms: await time(conn, () => conn.transaction(loop)) },
    { name: 'executeMany', ms: await time(conn, many) },
    { name: 'executeMany, one transaction', ms: await time(conn, () => conn.transaction(many)) },
  ];
  await conn.query(`truncate table ${TABLE}`);
  results.push(await runJConnect(server));
  await conn.query(`drop table ${TABLE}`);
  await conn.close();

  console.log(`${ROWS} rows; ${machine()}`);
  console.log(version.split('/').slice(0, 3).join('/'));
  console.log(`| case | median ms | rows/s |\n|---|---:|---:|`);
  for (const r of results) {
    if (r.ms === undefined) {
      console.log(`| ${r.name} | skipped: ${r.skipped} | |`);
      continue;
    }
    const ms = median(r.ms);
    const rate = Math.round(ROWS / (ms / 1000)).toLocaleString('en-US');
    console.log(`| ${r.name} | ${Math.round(ms)} | ${rate} |`);
  }
  if (flags.json !== undefined) writeFileSync(flags.json, JSON.stringify(results, null, 2));
}

function machine(): string {
  const cpu = cpus()[0]?.model ?? 'unknown CPU';
  return `${cpu}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GiB, ${type()}, Node ${process.version}`;
}

await main();
