// conn.query() against the live server (docs/protocol/03 §2.3, §5, §6):
// multi-statement batches with messages and errors between the result
// sets, database and transaction tracking, and a large result.

import { afterEach, expect, it } from 'vitest';
import { type Connection, connect } from '../../src/connection.ts';
import { ServerError } from '../../src/errors.ts';
import type { RowMode } from '../../src/result.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;

const open: Connection[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

async function connection(
  options: { database?: string; rowMode?: RowMode } = {},
): Promise<Connection> {
  const conn = await connect({ host, port, user, password, database, ...options });
  open.push(conn);
  return conn;
}

async function serverError(promise: Promise<unknown>): Promise<ServerError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ServerError);
  return error as ServerError;
}

describeIntegration('query()', () => {
  it('a batch: result sets in order, row counts, print between them', async () => {
    const conn = await connection();
    const result = await conn.query(
      "select 1 as a print 'one done' select 'two' as b, 3 as c union all select 'four', 5 print 'all done'",
    );
    expect(result.resultSets.map((s) => s.rows)).toEqual([
      [{ a: 1 }],
      [
        { b: 'two', c: 3 },
        { b: 'four', c: 5 },
      ],
    ]);
    expect(result.rows).toEqual([{ a: 1 }]);
    expect(result.rowCounts).toEqual([1, 2]);
    expect(result.messages).toEqual([
      expect.objectContaining({ number: 0, severity: 10, message: 'one done', line: 1 }),
      expect.objectContaining({ number: 0, severity: 10, message: 'all done' }),
    ]);
  });

  it('raiserror (always severity 16 in ASE) rejects after the batch ran to its end', async () => {
    const conn = await connection();
    const error = await serverError(
      conn.query("select 1 as a print 'info' raiserror 50001 'boom' select 2 as b print 'after'"),
    );
    expect(error).toMatchObject({ code: 'ESERVER', number: 50001, severity: 16, message: 'boom' });
    expect(error.messages.map((m) => [m.severity, m.message])).toEqual([
      [10, 'info'],
      [16, 'boom'],
      [10, 'after'],
    ]);
    // raiserror doesn't stop the batch (03 §5.7).
    expect(error.partial?.resultSets.map((s) => s.rows)).toEqual([[{ a: 1 }], [{ b: 2 }]]);
    expect(conn.state).toBe('ready');
    expect((await conn.query('select 3 as c')).rows).toEqual([{ c: 3 }]);
  });

  it('an error that aborts the batch keeps the result sets before it', async () => {
    const conn = await connection();
    const error = await serverError(
      conn.query("select 1 as a select convert(int, 'x') as b select 2 as c"),
    );
    // 249: syntax error during explicit conversion, which aborts the batch.
    expect(error.number).toBe(249);
    expect(error.partial?.resultSets[0]?.rows).toEqual([{ a: 1 }]);
    expect(error.partial?.resultSets.flatMap((s) => s.rows)).toEqual([{ a: 1 }]);
    expect((await conn.query('select 3 as c')).rows).toEqual([{ c: 3 }]);
  });

  it('a compile error runs nothing of the batch', async () => {
    const conn = await connection();
    const error = await serverError(conn.query('select 1 as a select * from no_such_table'));
    expect(error).toMatchObject({ number: 208, severity: 16, sqlState: '42000' });
    expect(error.partial?.resultSets).toEqual([]);
  });

  it("a trigger's counts are in rowCounts, not in statementCounts; done events say which", async () => {
    const conn = await connection();
    const t = `trg_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
    await conn.query(`create table ${t}_a (i int)
      create table ${t}_b (i int)
      insert ${t}_b values (1) insert ${t}_b values (2) insert ${t}_b values (3)`);
    try {
      await conn.query(`create trigger ${t}_t on ${t}_a for insert as update ${t}_b set i = i + 1`);
      const result = await conn.query(`insert ${t}_a values (1)`);
      expect(result.rowCounts).toEqual([3, 1]);
      expect(result.statementCounts).toEqual([1]);
      const tokens: string[] = [];
      for await (const event of conn.execute(`insert ${t}_a values (2)`)) {
        if (event.kind === 'done') tokens.push(`${event.token} ${event.rowCount}`);
      }
      expect(tokens).toEqual(['DONEINPROC 3', 'DONE 1']);
      // A procedure, or a prepared statement, counts as one statement: its last count.
      const ps = await conn.prepare(`insert ${t}_a values (?)`);
      const prepared = await ps.query([3]);
      expect(prepared.rowCounts).toEqual([3, 1]);
      expect(prepared.statementCounts).toEqual([1]);
      await ps.close();
    } finally {
      await conn.query(`drop table ${t}_a drop table ${t}_b`);
    }
  });

  it('DML row counts, and none for DDL', async () => {
    const conn = await connection();
    const result = await conn.query(
      [
        'create table #q (id int, v varchar(10) null)',
        "insert into #q values (1, 'a')",
        'insert into #q select id + 1, v from #q union all select 10, null',
        "update #q set v = 'z' where id > 1",
        'select id, v from #q order by id',
      ].join('\n'),
    );
    expect(result.rowCounts).toEqual([1, 2, 2, 3]);
    expect(result.rows).toEqual([
      { id: 1, v: 'a' },
      { id: 2, v: 'z' },
      { id: 10, v: 'z' },
    ]);
  });

  it('use updates conn.database', async () => {
    const conn = await connection({ database: 'tempdb' });
    expect(conn.database).toBe('tempdb');
    const result = await conn.query(`use ${database}`);
    expect(conn.database).toBe(database);
    expect(result.messages.map((m) => m.number)).toEqual([5701]);
    expect((await conn.query('select db_name() as db')).rows).toEqual([{ db: database }]);
  });

  it('tracks whether a transaction is open', async () => {
    const conn = await connection();
    expect(conn.inTransaction).toBe(false);
    await conn.query('begin tran');
    expect(conn.inTransaction).toBe(true);
    expect((await conn.query('select @@trancount as n')).rows).toEqual([{ n: 1 }]);
    expect(conn.inTransaction).toBe(true);
    await conn.query('rollback tran');
    expect(conn.inTransaction).toBe(false);
  });

  it('10,000 rows', async () => {
    const conn = await connection({ rowMode: 'array' });
    const result = await conn.query(
      [
        'set rowcount 10000',
        'select a.number as n, b.name as s from master..spt_values a, master..spt_values b',
        'set rowcount 0',
      ].join('\n'),
    );
    expect(result.resultSets).toHaveLength(1);
    expect(result.rows).toHaveLength(10_000);
    expect(result.rowCounts).toEqual([10_000]);
    expect(result.rows.every((row) => Array.isArray(row) && row.length === 2)).toBe(true);
  });

  it("returns '' as ' ' (ASE has no empty string)", async () => {
    const conn = await connection();
    const result = await conn.query("select '' as e, convert(varchar(5), '') as v");
    expect(result.rows).toEqual([{ e: ' ', v: ' ' }]);
  });

  it('rowMode array keeps columns that share a name; object keeps the later', async () => {
    const conn = await connection();
    // ASE refuses two aliases alike, but not two columns alike.
    const sql =
      'select a.name, b.name from master..sysdatabases a, master..sysdatabases b where a.dbid = 1 and b.dbid = 2';
    expect((await conn.query(sql)).rows).toEqual([{ name: 'tempdb' }]);
    expect((await conn.query(sql, undefined, { rowMode: 'array' })).rows).toEqual([
      ['master', 'tempdb'],
    ]);
  });

  it('exec: the rows, every count inside, the return status, a final DONEPROC', async () => {
    const conn = await connection();
    const name = `q_exec_${process.pid}`;
    // The procedure refers to #pq, so it must exist first.
    await conn.query(
      'create table #pq (x int) insert into #pq values (1) insert into #pq values (2)',
    );
    await conn.query(
      `create procedure ${name} @n int as begin declare @v int select @v = @n select @n as n, @v as v update #pq set x = x + 1 return @n + 1 end`,
    );
    try {
      const result = await conn.query(`exec ${name} 5`);
      expect(result.rows).toEqual([{ n: 5, v: 5 }]);
      // The assignment, the select, the update, and the return.
      expect(result.rowCounts).toEqual([1, 1, 2, 1]);
      expect(result.returnStatus).toBe(6);
      await conn.query('begin tran');
      expect((await conn.query(`exec ${name} 6`)).returnStatus).toBe(7);
      expect(conn.inTransaction).toBe(true);
      await conn.query('rollback tran');
    } finally {
      await conn.query(`drop procedure ${name}`);
    }
  });

  it('queries issued together run one after another', async () => {
    const conn = await connection();
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => conn.query(`select ${i} as i`)),
    );
    expect(results.map((r) => r.rows)).toEqual([0, 1, 2, 3, 4].map((i) => [{ i }]));
  });
  it('COMPUTE rows: a result set after the rows each one sums up (03 §5.3)', async () => {
    const conn = await connection();
    const result = await conn.query(
      `create table #c (g int, v varchar(10), u unichar(5) null)
       insert #c values (1, 'a', 'x') insert #c values (1, 'b', null) insert #c values (2, 'c', 'z')
       select g, v, u from #c order by g, v compute count(v), max(u) by g compute sum(g), count_big(g)`,
    );
    expect(result.resultSets.map((s) => [s.compute, s.rows])).toEqual([
      [
        undefined,
        [
          { g: 1, v: 'a', u: 'x' },
          { g: 1, v: 'b', u: null },
        ],
      ],
      [{ id: 1, by: ['g'] }, [{ 'count(v)': 2, 'max(u)': 'x' }]],
      [undefined, [{ g: 2, v: 'c', u: 'z' }]],
      [{ id: 1, by: ['g'] }, [{ 'count(v)': 1, 'max(u)': 'z' }]],
      [{ id: 2, by: [] }, [{ 'sum(g)': 4, 'count_big(g)': 3n }]],
    ]);
    // ALTFMT's usertype is the operand's: the types come from the values' datatypes.
    expect(result.resultSets[4]?.columns.map((c) => [c.name, c.type, c.aggregate])).toEqual([
      ['sum(g)', 'int', 'sum'],
      ['count_big(g)', 'bigint', 'count_big'],
    ]);
    // `rows`: every row of the select, its groups together.
    expect(result.rows.map((r) => r.v)).toEqual(['a', 'b', 'c']);
    // One count for the select, compute rows included.
    expect(result.rowCounts.at(-1)).toBe(6);
    // The connection is in step after a unichar compute, whose ALTFMT length ASE gets wrong.
    expect((await conn.query('select 1 as one')).rows).toEqual([{ one: 1 }]);
  });

  it('COMPUTE over no rows: a compute row of NULLs all the same', async () => {
    const conn = await connection();
    const result = await conn.query('select id from sysobjects where 1 = 0 compute max(id)');
    expect(result.resultSets.map((s) => s.rows)).toEqual([[], [{ 'max(id)': null }]]);
  });
});
