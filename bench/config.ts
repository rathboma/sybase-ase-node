// Shared settings of the benchmarks (docs/benchmarks.md): the server, from
// the same environment variables as the integration tests, and the table
// every live case reads.

import { fileURLToPath } from 'node:url';
import type { Connection } from '../src/index.ts';

export interface BenchServer {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

/** The docker defaults (docs/TESTING.md §3), overridden by `ASE_*` variables. */
export function benchServer(env: NodeJS.ProcessEnv = process.env): BenchServer {
  const value = (name: string, fallback: string): string => env[name] || fallback;
  return {
    host: value('ASE_HOST', '127.0.0.1'),
    port: Number(value('ASE_PORT', '5000')),
    user: value('ASE_USER', 'ase_test'),
    password: value('ASE_PASSWORD', 'ase_test_pw1'),
    database: value('ASE_DATABASE', 'ase_node_test'),
  };
}

// Named for its contents: a change to them takes a new name, so a table
// left from before is never timed in their place.
export const TABLE = 'bench_rows_v2';
export const TABLE_ROWS = 1_000_000;

/** The query every case times: mixed int, varchar, datetime and numeric columns. */
export const QUERY: string = `select id, label, created, amount from ${TABLE}`;

/** The query the recorded fixture holds: the same columns, fewer rows. */
export const FIXTURE_QUERY: string = `select top 1000 id, label, created, amount from ${TABLE} order by id`;

/** Our driver's session running FIXTURE_QUERY, recorded by bench/record-fixture.ts. */
export const FIXTURE: string = fileURLToPath(new URL('fixtures/rows-1000.jsonl', import.meta.url));

/**
 * Creates the table with its million rows if it isn't there (about 6 s on
 * the docker server). `select into` keeps the log small; the database
 * needs `select into/bulkcopy`, which docker/init-testdb.sql turns on.
 */
export async function ensureBenchTable(conn: Connection): Promise<void> {
  const exists = await conn.query(
    `select count(*) as n from sysobjects where name = '${TABLE}' and type = 'U'`,
  );
  if (exists.rows[0]?.n === 1) {
    const count = await conn.query(`select count(*) as n from ${TABLE}`);
    if (count.rows[0]?.n === TABLE_ROWS) return;
    await conn.query(`drop table ${TABLE}`);
  }
  await conn.query(`if object_id('bench_seq') is not null drop table bench_seq`);
  await conn.query(
    `select top ${TABLE_ROWS} n = identity(9) into bench_seq
       from master..spt_values a, master..spt_values b`,
  );
  // Labels of 5 to 31 characters; datetimes scattered over some 27 years,
  // a different day from one row to the next, with milliseconds.
  await conn.query(
    `select id = convert(int, n),
       label = 'row-' + convert(varchar(10), n)
         + substring('abcdefghijklmnopqrstuvwxyz', 1, convert(int, n % 21)),
       created = dateadd(ms, convert(int, (n * 7) % 1000),
         dateadd(mi, convert(int, (n * 104729) % 14000000), '2001-01-01')),
       amount = convert(numeric(12,2), (n * 7919 % 1000000000) / 100.0)
     into ${TABLE} from bench_seq`,
  );
  await conn.query('drop table bench_seq');
}
