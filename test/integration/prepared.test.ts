// Prepared statements against the live server (M9.1, docs/protocol/03 §4):
// one prepare reused for 1000 inserts with the format left out after the
// first, selects, `:name` placeholders, every kind of value, the server's
// refusals, transactions, a pool's release, and cancels that leave the
// connection in step. Run against the iso_1 16.0 server and the utf8 15.7
// one (docs/TESTING.md).

import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { ConnectOptions } from '../../src/config.ts';
import { type Connection, connect } from '../../src/connection.ts';
import type { DebugEvent } from '../../src/diagnostics.ts';
import { ServerError } from '../../src/errors.ts';
import { createPool } from '../../src/pool.ts';
import { DynamicOperation, DynamicStatus } from '../../src/protocol/requests/dynamic.ts';
import { TokenCode } from '../../src/protocol/tokens/index.ts';
import { sql } from '../../src/sql/statement.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;
const OPTIONS: ConnectOptions = { host, port, user, password, database };
const TABLE = 'm91_prepared';

const open: Connection[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

/** A dynamic request the driver sent: its operation and status. */
interface Sent {
  readonly operation: number;
  readonly status: number;
}

/** A connection, and the dynamic requests it sends as the debug hook sees them. */
async function connection(
  options: Partial<ConnectOptions> = {},
): Promise<{ conn: Connection; dynamics: Sent[] }> {
  const dynamics: Sent[] = [];
  let first = true;
  const debug = (event: DebugEvent): void => {
    if (event.kind !== 'packet' || event.dir !== 'c2s') return;
    const { bytes } = event;
    // The first packet of each message: its first token.
    if (first && (bytes[8] === TokenCode.DYNAMIC2 || bytes[8] === TokenCode.DYNAMIC)) {
      const at = bytes[8] === TokenCode.DYNAMIC2 ? 13 : 11;
      dynamics.push({ operation: bytes[at] as number, status: bytes[at + 1] as number });
    }
    first = ((bytes[1] as number) & 0x01) === 0x01;
  };
  const conn = await connect({ ...OPTIONS, debug, ...options });
  open.push(conn);
  return { conn, dynamics };
}

async function serverError(promise: Promise<unknown>): Promise<ServerError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ServerError);
  return error as ServerError;
}

describeIntegration('prepared statements, live', () => {
  beforeAll(async () => {
    const conn = await connect(OPTIONS);
    await conn.query(`if object_id('${TABLE}') is not null drop table ${TABLE}`);
    await conn.query(
      `create table ${TABLE} (id int not null, name varchar(40) null, amount numeric(10, 2) null, ` +
        'big bigint null, stamp datetime null, body text null, bin image null, uni unitext null)',
    );
    await conn.close();
  });

  afterAll(async () => {
    const conn = await connect(OPTIONS);
    await conn.query(`if object_id('${TABLE}') is not null drop table ${TABLE}`);
    await conn.close();
  });

  it('runs one prepared insert 1000 times, its format sent once', async () => {
    const { conn, dynamics } = await connection();
    await conn.query(`delete ${TABLE}`);
    const insert = await conn.prepare(`insert ${TABLE} (id, name, amount) values (?, ?, ?)`);
    expect(insert.parameters.map((p) => p.type)).toEqual(['int', 'varchar', 'numeric']);
    for (let id = 1; id <= 1000; id += 1) {
      const result = await insert.query([
        id,
        `name ${id}`,
        { type: sql.Decimal(10, 2), value: `${id}.25` },
      ]);
      expect(result.rowCounts).toEqual([1]);
    }
    await insert.close();
    const { rows } = await conn.query(
      `select count(*) as n, sum(id) as ids, sum(amount) as amounts, max(name) as last from ${TABLE}`,
    );
    expect(rows).toEqual([{ n: 1000, ids: 500500, amounts: '500750.00', last: 'name 999' }]);
    const ops = dynamics.map((d) => d.operation);
    expect(ops.filter((op) => op === DynamicOperation.PREPARE)).toHaveLength(1);
    expect(ops.filter((op) => op === DynamicOperation.EXEC)).toHaveLength(1000);
    expect(ops.at(-1)).toBe(DynamicOperation.DEALLOC);
    // The name's length decides its format (VARCHAR either way), so all but the first leave it out.
    const suppressed = dynamics.filter((d) => d.status & DynamicStatus.SUPPRESS_PARAMFMT);
    expect(suppressed).toHaveLength(999);
  });

  it('selects, with :name placeholders, the columns described at the prepare', async () => {
    const { conn } = await connection();
    await conn.query(
      `delete ${TABLE} insert ${TABLE} (id, name) values (1, 'a') insert ${TABLE} (id, name) values (2, 'b')`,
    );
    const select = await conn.prepare(
      `select id, name from ${TABLE} where id >= :low and id <= :high or id = :low order by id`,
    );
    expect(select.parameters.map((p) => [p.name, p.type])).toEqual([
      ['low', 'int'],
      ['high', 'int'],
      ['low', 'int'],
    ]);
    expect(select.columns.map((c) => [c.name, c.type])).toEqual([
      ['id', 'int'],
      ['name', 'varchar'],
    ]);
    expect((await select.query({ low: 1, high: 2 })).rows).toEqual([
      { id: 1, name: 'a' },
      { id: 2, name: 'b' },
    ]);
    expect((await select.query({ low: 2, high: 2 }, { rowMode: 'array' })).rows).toEqual([
      [2, 'b'],
    ]);
    const streamed: unknown[] = [];
    for await (const row of select.execute({ low: 0, high: 9 }).rows()) streamed.push(row);
    expect(streamed).toHaveLength(2);
    await select.close();
  });

  it('sends every kind of value: numerics of any size, bigints, dates, LOBs up to 1 MB, NULLs', async () => {
    const { conn } = await connection();
    await conn.query(`delete ${TABLE}`);
    const insert = await conn.prepare(
      `insert ${TABLE} (id, amount, big, stamp, body, bin, uni) values (?, ?, ?, ?, ?, ?, ?)`,
    );
    const body = 'é'.repeat(500_000);
    const bin = Buffer.alloc(1_000_000, 7);
    // 1 MB of unitext exhausts 15.7's heap ("heap memory per user"), by any request, until it restarts.
    const uni = '日本'.repeat(25_000);
    const at = new Date(Date.UTC(2026, 11, 4, 15, 30, 0, 500));
    await insert.query([
      1,
      { type: sql.Decimal(2, 1), value: '1.5' },
      2n ** 62n,
      at,
      body,
      bin,
      uni,
    ]);
    await insert.query([
      2,
      { type: sql.Decimal(38, 4), value: '3.2500' },
      null,
      null,
      null,
      null,
      null,
    ]);
    await insert.query([3, 7.25, -1n, null, 'x', Buffer.from('y'), 'z']);
    const { rows } = await conn.query(
      `select id, amount, big, stamp, datalength(body) as b, datalength(bin) as i, datalength(uni) as u, ` +
        `body from ${TABLE} order by id`,
      undefined,
      { types: { dateTime: 'string' } },
    );
    expect(rows.map(({ body: text, ...rest }) => ({ ...rest, same: text === body }))).toEqual([
      {
        id: 1,
        amount: '1.50',
        big: 2n ** 62n,
        stamp: '2026-12-04 15:30:00.500',
        b: expect.any(Number),
        i: 1_000_000,
        u: 100_000,
        same: true,
      },
      { id: 2, amount: '3.25', big: null, stamp: null, b: null, i: null, u: null, same: false },
      { id: 3, amount: '7.25', big: -1n, stamp: null, b: 1, i: 1, u: 2, same: false },
    ]);
    await insert.close();
  });

  it("surfaces the server's refusals as ServerErrors, nothing left prepared, the connection usable", async () => {
    const { conn } = await connection();
    const missing = await serverError(conn.prepare('select * from m91_no_such_table where id = ?'));
    expect(missing.number).toBe(208);
    // A string for a number the server won't convert (257): the driver does.
    const insert = await conn.prepare(`insert ${TABLE} (id) values (?)`);
    expect((await insert.query(['5'])).rowCounts).toEqual([1]);
    await expect(insert.query(['five'])).rejects.toMatchObject({ code: 'EPARAM' });
    // A typed one goes as typed.
    const typed = insert.query([{ type: sql.VarChar(5), value: '6' }]);
    expect((await serverError(typed)).number).toBe(257);
    expect((await conn.query('select 1 as one')).rows).toEqual([{ one: 1 }]);
    await insert.close();
    await expect(insert.query([6])).rejects.toMatchObject({ code: 'ECLOSED' });
  });

  it('a statement ASE refuses to precompile (7332) runs as a query', async () => {
    const { conn } = await connection();
    const ps = await conn.prepare('select ? as x, ? + 1 as y');
    expect(ps.precompiled).toBe(false);
    expect((await ps.query([5, 2])).rows).toEqual([{ x: 5, y: 3 }]);
    expect((await ps.query(['a', 3])).rows).toEqual([{ x: 'a', y: 4 }]);
    const named = await conn.prepare('select :v as v');
    expect((await named.query({ v: 'n' })).rows).toEqual([{ v: 'n' }]);
    // Its values are checked as a precompiled statement's are.
    await expect(ps.query()).rejects.toMatchObject({ code: 'EPARAM' });
    await ps.close();
    await named.close();
    await expect(ps.query([1, 1])).rejects.toMatchObject({ code: 'ECLOSED' });
  });

  it('converts a string to the numeric type the server inferred for its placeholder', async () => {
    const { conn } = await connection();
    await conn.query('create table #pn (id int, d numeric(10, 2) null)');
    const ps = await conn.prepare('insert #pn (id, d) values (?, ?)');
    expect(ps.parameters.map((p) => p.type)).toEqual(['int', 'numeric']);
    await ps.query(['1', null]);
    await ps.query([2, '2.5']);
    // Sent as written, not rounded: the server's own error for too many decimals.
    expect((await serverError(ps.query(['3', '1.005']))).number).toBe(241);
    const { rows } = await conn.query('select id, d from #pn order by id');
    expect(rows).toEqual([
      { id: 1, d: null },
      { id: 2, d: '2.50' },
    ]);
    // A comparison too: never against a rounded value (the server's 241, as for a typed one).
    const find = await conn.prepare('select id from #pn where d = ?');
    expect((await find.query(['2.5'])).rows).toEqual([{ id: 2 }]);
    expect((await serverError(find.query(['2.505']))).number).toBe(241);
    await find.close();
    await ps.close();
  });

  it('a temp table must exist when the statement is prepared; it then runs against it', async () => {
    const { conn } = await connection();
    expect((await serverError(conn.prepare('insert #m91 values (?)'))).number).toBe(208);
    await conn.query('create table #m91 (id int)');
    const insert = await conn.prepare('insert #m91 values (?)');
    await insert.query([1]);
    await insert.query([2]);
    expect((await conn.query('select sum(id) as s from #m91')).rows).toEqual([{ s: 3 }]);
  });

  it('outlives a rolled-back transaction, and closes on the connection after transaction()', async () => {
    const { conn, dynamics } = await connection();
    await conn.query(`delete ${TABLE}`);
    await conn.beginTransaction();
    const insert = await conn.prepare(`insert ${TABLE} (id) values (?)`);
    await insert.query([1]);
    await conn.rollback();
    await insert.query([2]);
    expect((await conn.query(`select id from ${TABLE}`)).rows).toEqual([{ id: 2 }]);
    await insert.close();

    let inTx: Awaited<ReturnType<Connection['prepare']>> | undefined;
    await conn.transaction(async (tx) => {
      inTx = await tx.prepare(`insert ${TABLE} (id) values (?)`);
      await inTx.query([3]);
    });
    const statement = inTx as NonNullable<typeof inTx>;
    await expect(statement.query([4])).rejects.toMatchObject({ code: 'ETRANSACTION' });
    await statement.close();
    expect(dynamics.at(-1)?.operation).toBe(DynamicOperation.DEALLOC);
    expect((await conn.query(`select id from ${TABLE} order by id`)).rows).toEqual([
      { id: 2 },
      { id: 3 },
    ]);
  });

  it("a pool deallocates a holder's statements on release", async () => {
    const operations: number[] = [];
    const pool = createPool({
      ...OPTIONS,
      max: 1,
      debug: (event) => {
        if (
          event.kind === 'token' &&
          (event.token.type === 'DYNAMIC' || event.token.type === 'DYNAMIC2')
        ) {
          operations.push((event.token as unknown as { operation: number }).operation);
        }
      },
    });
    try {
      const first = await pool.acquire();
      const kept = await first.prepare('select 1 where 1 = ?');
      await kept.query([1]);
      await first.release();
      await expect(kept.query([1])).rejects.toMatchObject({ code: 'ECLOSED' });
      expect(kept.closed).toBe(true);
      await kept.close();
      // Every answer is an ACK: three requests, the last the pool's DEALLOC.
      expect(operations).toEqual([
        DynamicOperation.ACK,
        DynamicOperation.ACK,
        DynamicOperation.ACK,
      ]);
      const second = await pool.acquire();
      const again = await second.prepare('select 1 where 1 = ?');
      expect((await again.query([1], { rowMode: 'array' })).rows).toEqual([[1]]);
      await second.release();
      expect(operations).toHaveLength(6);
    } finally {
      await pool.end();
    }
  });

  it('stays in step through cancels and timeouts of executions', async () => {
    const { conn } = await connection();
    const slow = await conn.prepare(
      "waitfor delay '00:01:00' select id from m91_prepared where id = ?",
    );
    const fast = await conn.prepare('select 1 as m where 1 = ?');
    for (let k = 0; k < 40; k += 1) {
      const delay = k % 4 === 0 ? 0 : 5 + (k % 7) * 3;
      const running =
        k % 2 === 0
          ? slow.query([k], { timeoutMs: delay + 1 })
          : (async () => {
              const query = slow.query([k]);
              await new Promise((resolve) => setTimeout(resolve, delay));
              await conn.cancel();
              return query;
            })();
      await expect(running).rejects.toMatchObject({
        code: expect.stringMatching(/^E(CANCEL|TIMEOUT)$/),
      });
      expect((await fast.query([1], { rowMode: 'array' })).rows).toEqual([[1]]);
      expect((await conn.query('select ? as m', [k])).rows).toEqual([{ m: k }]);
    }
    expect(conn.state).toBe('ready');
  });
});
