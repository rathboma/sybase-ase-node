// conn.executeMany() against the live server (docs/protocol/03 §2.1,
// §2.3): 10 000 rows into a table of ase_node_test with a count each, the
// values as sent, the failing row of a duplicate key by its index, an
// error that stops the batch, a statement that doesn't compile, several
// requests, triggers, `set nocount on`, and the transaction semantics.
// Run against the iso_1 16.0 server and the utf8 15.7 one (docs/TESTING.md).

import { afterEach, expect, it } from 'vitest';
import { type Connection, connect } from '../../src/connection.ts';
import { AseError, ServerError } from '../../src/errors.ts';
import { createPool } from '../../src/pool.ts';
import type { BatchResult } from '../../src/result.ts';
import { sql } from '../../src/sql/statement.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;

const open: Connection[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

async function connection(): Promise<Connection> {
  const conn = await connect({ host, port, user, password, database });
  open.push(conn);
  return conn;
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

function errorsOf(result: BatchResult): [number | undefined, number][] {
  return result.rowErrors.map(({ row, error }) => [row, error.number]);
}

/** A table of ase_node_test named for this run, dropped afterwards. */
async function table(conn: Connection, columns: string): Promise<string> {
  const name = `batch_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
  await conn.query(`create table ${name} (${columns})`);
  onDrop.push(name);
  return name;
}

const onDrop: string[] = [];

afterEach(async () => {
  if (onDrop.length === 0) return;
  const conn = await connect({ host, port, user, password, database });
  for (const name of onDrop.splice(0)) await conn.query(`drop table ${name}`);
  await conn.close();
});

async function ids(conn: Connection, from: string): Promise<number[]> {
  const { rows } = await conn.query<[number]>(`select id from ${from} order by id`, undefined, {
    rowMode: 'array',
  });
  return rows.map(([id]) => id);
}

describeIntegration('executeMany()', () => {
  it('inserts 10 000 rows into a table of ase_node_test, a count of 1 for each, the values as sent', async () => {
    const conn = await connection();
    const name = await table(
      conn,
      'id int not null primary key, name varchar(40) null, amount numeric(12, 2) null, ' +
        'happened datetime null, big bigint null, ok bit not null',
    );
    const rows = Array.from({ length: 10_000 }, (_, i) => [
      i,
      i % 7 === 0 ? null : `name ${i}`,
      i % 5 === 0 ? null : i % 2 === 0 ? i / 4 : i,
      new Date(Date.UTC(2026, 0, 1) + i * 60_000),
      i % 3 === 0 ? 2 ** 40 + i : i,
      i % 2 === 0,
    ]);
    const result = await conn.executeMany(
      `insert ${name} (id, name, amount, happened, big, ok) values (?, ?, ?, ?, ?, ?)`,
      rows,
    );
    expect(result.rowsRun).toBe(10_000);
    expect(result.rowCounts).toHaveLength(10_000);
    expect(result.rowCounts.every((count) => count === 1)).toBe(true);
    expect(result.rowErrors).toEqual([]);
    const { rows: summary } = await conn.query(
      `select count(*) as n, count(name) as names, sum(amount) as total,
              sum(convert(int, ok)) as oks, max(big) as big, max(happened) as last
       from ${name}`,
      undefined,
      { types: { decimal: 'string', bigint: 'bigint', dateTime: 'string' } },
    );
    const expectedTotal = rows.reduce((sum, row) => sum + ((row[2] as number | null) ?? 0), 0);
    expect(summary[0]).toEqual({
      n: 10_000,
      names: rows.filter((row) => row[1] !== null).length,
      total: expectedTotal.toFixed(2),
      oks: 5_000,
      big: BigInt(2 ** 40 + 9_999),
      last: '2026-01-07 22:39:00.000',
    });
    const { rows: one } = await conn.query(`select * from ${name} where id = 43`, undefined, {
      types: { decimal: 'string', bigint: 'bigint' },
    });
    expect(one[0]).toMatchObject({
      id: 43,
      name: 'name 43',
      amount: '43.00',
      big: 43n,
      ok: false,
    });
  });

  it('reports a duplicate key by its row; the other rows run', async () => {
    const conn = await connection();
    const name = await table(conn, 'id int not null primary key, v varchar(10) null');
    const rows = [
      [1, 'a'],
      [2, 'b'],
      [1, 'dup'],
      [3, 'c'],
    ];
    const error = await rejection(conn.executeMany(`insert ${name} values (?, ?)`, rows));
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ number: 2601, row: 2 });
    const partial = (error as ServerError).partial as BatchResult;
    expect(partial.rowCounts).toEqual([1, 1, 0, 1]);
    expect(errorsOf(partial)).toEqual([[2, 2601]]);
    expect(await ids(conn, name)).toEqual([1, 2, 3]);
    // errors: 'report' resolves with the same.
    const report = await conn.executeMany(
      `insert ${name} values (?, ?)`,
      [
        [4, 'd'],
        [2, 'x'],
      ],
      {
        errors: 'report',
      },
    );
    expect(report.rowCounts).toEqual([1, 0]);
    expect(errorsOf(report)).toEqual([[1, 2601]]);
  });

  it('counts by row for updates and deletes, 0 where nothing matched', async () => {
    const conn = await connection();
    const name = await table(conn, 'id int, v varchar(10) null');
    await conn.executeMany(`insert ${name} (id) values (?)`, [[1], [2], [3], [4]]);
    const updated = await conn.executeMany(`update ${name} set v = ? where id >= ?`, [
      ['x', 3],
      ['y', 99],
      ['z', 1],
    ]);
    expect(updated.rowCounts).toEqual([2, 0, 4]);
    const deleted = await conn.executeMany(`delete ${name} where id = :id`, [{ id: 1 }, { id: 9 }]);
    expect(deleted.rowCounts).toEqual([1, 0]);
  });

  it('a NULL numeric in the first row of a request (which ends the session on ASE 16.0 SP03)', async () => {
    const conn = await connection();
    const name = await table(conn, 'id int, d numeric(10, 2) null, f float null');
    const d = (value: string | null) => ({ type: sql.Decimal(10, 2), value });
    const inserted = await conn.executeMany(`insert ${name} (id, d, f) values (?, ?, ?)`, [
      [1, d(null), d(null)],
      [2, d('1.5'), d(null)],
      [3, d(null), d('2.5')],
    ]);
    expect(inserted.rowCounts).toEqual([1, 1, 1]);
    const updated = await conn.executeMany(`update ${name} set d = ? where id = ?`, [
      [d(null), 2],
      [d('4.25'), 1],
    ]);
    expect(updated.rowCounts).toEqual([1, 1]);
    const { rows } = await conn.query(`select id, d, f from ${name} order by id`);
    expect(rows).toEqual([
      { id: 1, d: '4.25', f: null },
      { id: 2, d: null, f: null },
      { id: 3, d: null, f: 2.5 },
    ]);
  });

  it('an error that aborts the batch stops it at its row: no later row runs', async () => {
    const conn = await connection();
    const name = await table(conn, 'id int');
    const result = await conn.executeMany(
      `insert ${name} values (convert(int, ?))`,
      [['1'], ['2'], ['x'], ['4']],
      { errors: 'report' },
    );
    expect(result.rowCounts).toEqual([1, 1, 0]);
    expect(result.rowsRun).toBe(3);
    expect(errorsOf(result)).toEqual([[2, 249]]);
    // Outside a transaction, the rows before it stay.
    expect(await ids(conn, name)).toEqual([1, 2]);
  });

  it('a statement that does not compile runs no row: the error has none', async () => {
    const conn = await connection();
    const error = await rejection(conn.executeMany('insert no_such_table values (?)', [[1], [2]]));
    expect(error).toMatchObject({ number: 208, row: undefined });
    expect((error as ServerError).partial).toMatchObject({ rowCounts: [], rowsRun: 0 });
    // Anything but one DML statement: 16816.
    const select = await rejection(conn.executeMany('select ?', [[1], [2]]));
    expect(select).toMatchObject({ number: 16816 });
    expect(conn.state).toBe('ready');
  });

  it('inside transaction(): all or nothing', async () => {
    const conn = await connection();
    const name = await table(conn, 'id int not null primary key');
    const failed = await rejection(
      conn.transaction(async (tx) => {
        await tx.executeMany(`insert ${name} values (?)`, [[1], [2], [1], [3]]);
      }),
    );
    expect(failed).toMatchObject({ number: 2601, row: 2 });
    expect(await ids(conn, name)).toEqual([]);
    expect(conn.inTransaction).toBe(false);
    await conn.transaction(async (tx) => {
      const result = await tx.executeMany(`insert ${name} values (?)`, [[1], [2], [3]]);
      expect(result.rowCounts).toEqual([1, 1, 1]);
    });
    expect(await ids(conn, name)).toEqual([1, 2, 3]);
  });

  it('a duplicate key leaves an open transaction open; an aborting error rolls it back', async () => {
    const conn = await connection();
    const name = await table(conn, 'id int not null primary key');
    await conn.beginTransaction();
    const dup = await conn.executeMany(`insert ${name} values (?)`, [[1], [1], [2]], {
      errors: 'report',
    });
    expect(dup.rowCounts).toEqual([1, 0, 1]);
    expect(conn.inTransaction).toBe(true);
    const abort = await conn.executeMany(
      `insert ${name} values (convert(int, ?))`,
      [['3'], ['x']],
      {
        errors: 'report',
      },
    );
    expect(abort.rowCounts).toEqual([1, 0]);
    expect(conn.inTransaction).toBe(false);
    expect(await ids(conn, name)).toEqual([]);
  });

  it('cut short by destroy(mine): rejects with a new error carrying partial; mine is left alone (#94)', async () => {
    const conn = await connection();
    const name = await table(conn, 'id int, v varchar(1000) null');
    const rows = Array.from({ length: 20_000 }, (_, i) => [i, 'v'.repeat(100)]);
    const closed: unknown[] = [];
    conn.on('close', (error) => closed.push(error));
    const mine = new AseError('ECLOSED', 'mine');
    const batch = conn.executeMany(`insert ${name} values (?, ?)`, rows);
    setTimeout(() => conn.destroy(mine), 30);
    const error = (await rejection(batch)) as AseError;
    expect(error).not.toBe(mine);
    expect(error.cause).toBe(mine);
    expect(error.partial).toBeDefined();
    expect(mine.partial).toBeUndefined();
    expect(closed).toEqual([mine]);
    expect(closed[0]).not.toHaveProperty('partial');
  });

  it('many rows go as several requests; an aborting error in one stops the ones after it', async () => {
    const conn = await connection();
    const name = await table(conn, 'id int, v varchar(1000) null');
    // About 18 rows to a request. (Not 1 000-byte rows, a request each: on
    // 15.7 an abort in a request's first row ends the session, 03 §2.4.)
    const value = 'v'.repeat(100);
    const count = 500;
    const rows = Array.from({ length: count }, (_, i) => [String(i), value]);
    const result = await conn.executeMany(`insert ${name} values (convert(int, ?), ?)`, rows);
    expect(result.rowsRun).toBe(count);
    expect(result.rowCounts.every((c) => c === 1)).toBe(true);
    expect((await conn.query(`select count(*) as n from ${name}`)).rows).toEqual([{ n: count }]);
    // A bad value in the first request: the later ones are never sent.
    await conn.query(`truncate table ${name}`);
    rows[10] = ['x', value];
    const stopped = await conn.executeMany(`insert ${name} values (convert(int, ?), ?)`, rows, {
      errors: 'report',
    });
    expect(stopped.rowsRun).toBe(11);
    expect(errorsOf(stopped)).toEqual([[10, 249]]);
    expect((await conn.query(`select count(*) as n from ${name}`)).rows).toEqual([{ n: 10 }]);
  });

  it('row data after a row that stops the batch is never run as a request (15.7)', async () => {
    // 15.7 reads the packets after the one where the batch stopped as
    // requests of their own: a value laid out as a LANGUAGE token at a
    // packet's start ran as SQL when a request spanned packets (03 §2.4).
    const admin = await connection();
    const target = await table(admin, 'id int');
    const conn = await connection();
    const name = await table(conn, 'id int, s varchar(255)');
    const rows: string[][] = Array.from({ length: 60 }, (_, i) => [
      i === 1 ? 'xx' : '00',
      'a'.repeat(200),
    ]);
    // Row 9's value, at its 114th character: the start of the second
    // 2048-byte packet when all 60 rows went as one request.
    const text = Buffer.from(`insert ${target} values (42) --`);
    const token = Buffer.alloc(6 + text.length);
    token[0] = 0x21;
    token.writeUInt32LE(76 + 60 * 205 - 2045, 1);
    text.copy(token, 6);
    const value = Buffer.from(rows[9]?.[1] as string, 'latin1');
    token.copy(value, 114);
    (rows[9] as string[])[1] = value.toString('latin1');
    const result = await conn.executeMany(`insert ${name} values (convert(int, ?), ?)`, rows, {
      errors: 'report',
    });
    expect(errorsOf(result)).toEqual([[1, 249]]);
    expect(await ids(admin, target)).toEqual([]);
    expect(conn.state).toBe('ready');
  });

  it("a trigger's error belongs to its row, which ran; its rollback stops the batch", async () => {
    const conn = await connection();
    const name = await table(conn, 'id int');
    await conn.query(
      `create trigger ${name}_t on ${name} for insert as
         if exists (select 1 from inserted where id = 2) raiserror 20001 'no 2'
         if exists (select 1 from inserted where id = 12) rollback transaction`,
    );
    const raised = await conn.executeMany(`insert ${name} values (?)`, [[1], [2], [3]], {
      errors: 'report',
    });
    expect(raised.rowCounts).toEqual([1, 1, 1]);
    expect(errorsOf(raised)).toEqual([[1, 20001]]);
    const rolledBack = await conn.executeMany(`insert ${name} values (?)`, [[11], [12], [13]], {
      errors: 'report',
    });
    // The server says nothing, but the row was undone: count 0, an error.
    expect(rolledBack.rowsRun).toBe(2);
    expect(rolledBack.rowCounts).toEqual([1, 0]);
    expect(errorsOf(rolledBack)).toEqual([[1, 0]]);
    expect(rolledBack.rowErrors[0]?.error.message).toMatch(/trigger rolled the transaction back/);
    expect(await ids(conn, name)).toEqual([1, 2, 3, 11]);
    // The state the rollback left doesn't make the next batch's rows look rolled back.
    const after = await conn.executeMany(`insert ${name} values (?)`, [[21], [22]]);
    expect(after.rowCounts).toEqual([1, 1]);
    // Thrown by default; as the last row of a request too, so the next isn't sent.
    const wide = await table(conn, 'id int, v varchar(1900)');
    await conn.query(
      `create trigger ${wide}_t on ${wide} for insert as
         if exists (select 1 from inserted where id = 12) rollback transaction`,
    );
    const error = await conn
      .executeMany(`insert ${wide} values (?, ?)`, [
        [11, 'a'],
        [12, 'a'],
        [13, 'x'.repeat(1900)],
      ])
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServerError);
    expect((error as ServerError).row).toBe(1);
    expect(((error as ServerError).partial as BatchResult).rowsRun).toBe(2);
    expect(await ids(conn, wide)).toEqual([11]);
  });

  it('under set nocount on: -1 for the rows that ran, 0 for a failed one', async () => {
    const conn = await connection();
    const name = await table(conn, 'id int not null primary key');
    await conn.query('set nocount on');
    const result = await conn.executeMany(`insert ${name} values (?)`, [[1], [1], [2]], {
      errors: 'report',
    });
    expect(result.rowCounts).toEqual([-1, 0, -1]);
    expect(errorsOf(result)).toEqual([[1, 2601]]);
    await conn.query('set nocount off');
  });

  it('strings, some the server charset can’t hold, and binaries of several lengths', async () => {
    const conn = await connection();
    const name = await table(conn, 'id int, s univarchar(400) null, b varbinary(900) null');
    const rows = [
      [1, 'a', Buffer.of(1)],
      [2, '日本語', Buffer.alloc(900, 2)],
      [3, 'é'.repeat(400), null],
      [4, null, Buffer.alloc(0)],
    ];
    await conn.executeMany(`insert ${name} values (?, ?, ?)`, rows);
    const { rows: back } = await conn.query<[number, string | null, Buffer | null]>(
      `select id, s, b from ${name} order by id`,
      undefined,
      { rowMode: 'array' },
    );
    expect(back).toEqual([
      [1, 'a', Buffer.of(1)],
      [2, '日本語', Buffer.alloc(900, 2)],
      [3, 'é'.repeat(400), null],
      [4, null, Buffer.of(0)],
    ]);
  });

  it('refuses before sending: values of no common format, and BLOBs', async () => {
    const conn = await connection();
    const name = await table(conn, 'id int null, s text null');
    const mixed = await rejection(
      conn.executeMany(`insert ${name} values (?, ?)`, [
        [1, 'x'],
        [2, 3],
      ]),
    );
    expect(mixed).toBeInstanceOf(AseError);
    expect(mixed).toMatchObject({ code: 'EPARAM' });
    const blob = await rejection(
      conn.executeMany(`insert ${name} values (?, ?)`, [
        [1, 'a'],
        [2, 'x'.repeat(20_000)],
      ]),
    );
    expect(blob).toMatchObject({ code: 'EPARAM' });
    expect(blob.message).toMatch(/^row 1, parameter \?2: .*BLOB/);
    expect(await ids(conn, name)).toEqual([]);
    // Typed, the values go.
    await conn.executeMany(`insert ${name} (id) values (?)`, [
      [{ type: sql.Int, value: 1 }],
      [{ type: sql.Int, value: null }],
    ]);
    expect(await ids(conn, name)).toEqual([null as unknown as number, 1]);
  });

  it('from a pool', async () => {
    const setup = await connection();
    const name = await table(setup, 'id int');
    const pool = createPool({ host, port, user, password, database, max: 1 });
    try {
      const result = await pool.executeMany(`insert ${name} values (?)`, [[1], [2]]);
      expect(result.rowCounts).toEqual([1, 1]);
      const held = await pool.withConnection((conn) =>
        conn.executeMany(`insert ${name} values (?)`, [[3]]),
      );
      expect(held.rowCounts).toEqual([1]);
    } finally {
      await pool.end();
    }
  });
});
