// Differential tests (docs/TESTING.md §4): every query of the corpus
// through SAP's jConnect and through the driver, compared value by value,
// so a subtle decoding bug (a tick, a byte order, a digit) shows up as a
// difference with SAP's own driver. Opt-in: RUN_DIFFERENTIAL=1, with Java
// 17+, jConnect (see ./jconnect.ts) and a server (ASE_HOST and friends,
// the docker defaults otherwise). `npm run test:differential`.
//
// Compared, per case: the result sets (count, columns, rows, values after
// the normalisation table in ./normalise.ts) and the error numbers, in
// order, which must also be the ones the case expects (none, unless it
// says): a case that failed alike on both sides would compare nothing.
// Not compared: row counts (JDBC gives update counts only for statements
// without rows, ours count rows too), messages below error severity, and
// column lengths (ours are bytes in the client charset, jConnect's display
// sizes).

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Connection, connect, ServerError } from '../../src/index.ts';
import type { ResultSet } from '../../src/result.ts';
import { serverConfig } from '../helpers/server.ts';
import { type Case, CORPUS } from './corpus.ts';
import { type JdbcEvent, type JdbcResultSet, runJConnect } from './jconnect.ts';
import { columnDifferences, normalise, type SessionFacts } from './normalise.ts';

const enabled = process.env.RUN_DIFFERENTIAL === '1';

/** The values shown in a difference, shortened. */
function show(value: unknown): string {
  const text =
    typeof value === 'string'
      ? JSON.stringify(value)
      : Buffer.isBuffer(value)
        ? `<Buffer ${value.toString('hex')}>`
        : typeof value === 'bigint'
          ? `${value}n`
          : String(value);
  return text.length > 80 ? `${text.slice(0, 77)}...(${text.length})` : text;
}

/** What the driver returned for a case: its result sets and error numbers. */
async function runOurs(
  conn: Connection,
  sql: string,
): Promise<{ resultSets: ResultSet<unknown[]>[]; errors: number[] }> {
  const errors = (messages: readonly { severity: number; number: number }[]): number[] =>
    messages.filter((m) => m.severity > 10).map((m) => m.number);
  try {
    const result = await conn.query(sql, [], { rowMode: 'array' });
    return { resultSets: result.resultSets, errors: errors(result.messages) };
  } catch (error) {
    if (!(error instanceof ServerError) || error.partial === undefined) throw error;
    return {
      resultSets: error.partial.resultSets as ResultSet<unknown[]>[],
      errors: errors(error.messages),
    };
  }
}

/** Every difference between one result set of ours and jConnect's. */
function resultSetDifferences(
  ours: ResultSet<unknown[]>,
  theirs: JdbcResultSet,
  session: SessionFacts,
): string[] {
  const differences: string[] = [];
  if (ours.columns.length !== theirs.columns.length) {
    return [`columns: ours ${ours.columns.length}, jConnect ${theirs.columns.length}`];
  }
  ours.columns.forEach((column, i) => {
    const jdbc = theirs.columns[i];
    if (jdbc === undefined) return;
    for (const d of columnDifferences(column, jdbc, session)) {
      differences.push(`column ${i}: ${d}`);
    }
  });
  if (ours.rows.length !== theirs.rows.length) {
    differences.push(`rows: ours ${ours.rows.length}, jConnect ${theirs.rows.length}`);
  }
  const rows = Math.min(ours.rows.length, theirs.rows.length);
  for (let r = 0; r < rows && differences.length < 20; r++) {
    ours.columns.forEach((column, c) => {
      const value = ours.rows[r]?.[c];
      const jdbc = theirs.rows[r]?.[c] ?? null;
      const [a, b] = normalise(column, value, jdbc);
      if (a !== b) {
        differences.push(
          `row ${r} ${column.name || `column ${c}`} (${column.type}): ours ${show(value)}, ` +
            `jConnect ${show(jdbc)}`,
        );
      }
    });
  }
  return differences;
}

/**
 * Every difference between what the driver and jConnect returned for one
 * case, and between jConnect's errors and the ones the case expects.
 */
function differences(
  testCase: Case,
  ours: { resultSets: ResultSet<unknown[]>[]; errors: number[] },
  theirs: readonly JdbcEvent[],
  session: SessionFacts,
): string[] {
  const out: string[] = [];
  const theirSets = theirs.flatMap((e) => ('resultSet' in e ? [e.resultSet] : []));
  const theirErrors = theirs.flatMap((e) => ('error' in e ? [e.error.code] : []));
  const expected = testCase.errors ?? [];
  if (theirErrors.join() !== expected.join()) {
    const messages = theirs.flatMap((e) => ('error' in e ? [e.error.message] : []));
    out.push(
      `the case expects errors [${expected.join(', ')}], jConnect got [${theirErrors.join(', ')}]: ` +
        messages.join(' | '),
    );
  }
  if (ours.errors.join() !== theirErrors.join()) {
    out.push(`errors: ours [${ours.errors.join(', ')}], jConnect [${theirErrors.join(', ')}]`);
  }
  if (ours.resultSets.length !== theirSets.length) {
    out.push(`result sets: ours ${ours.resultSets.length}, jConnect ${theirSets.length}`);
  }
  ours.resultSets.forEach((set, i) => {
    const jdbc = theirSets[i];
    if (jdbc === undefined) return;
    for (const d of resultSetDifferences(set, jdbc, session)) out.push(`result set ${i}: ${d}`);
  });
  return out;
}

describe.skipIf(!enabled)('differential: the driver against jConnect', () => {
  const { host, port, user, password, database } = serverConfig;
  let oracle: JdbcEvent[][] = [];
  let conn: Connection | undefined;
  let session: SessionFacts = { csExpansion: 1 };

  beforeAll(async () => {
    conn = await connect({ host, port, user, password, database });
    oracle = await runJConnect(
      CORPUS.map((c) => c.sql),
      { host, port, user, password, database },
    );
    const { rows } = await conn.query('select @@client_csexpansion', [], { rowMode: 'array' });
    session = { csExpansion: Number(rows[0]?.[0]) };
  }, 300_000);

  afterAll(async () => {
    await conn?.close();
  });

  it.each(CORPUS.map((c, i) => [c.name, c, i] as const))('%s', async (_, testCase, i) => {
    if (conn === undefined) throw new Error('not connected');
    const ours = await runOurs(conn, testCase.sql);
    expect(differences(testCase, ours, oracle[i] ?? [], session)).toEqual([]);
  });
});
