// The pool against the live server (M8.2): 50 concurrent queries over at
// most 5 sessions (counted by the server, in sysprocesses), a connection
// given back mid-transaction rolled back before reuse, the acquire timeout,
// end() waiting for work in flight, and a connection the server kills.
// Run against the iso_1 16.0 server and the utf8 15.7 one (docs/TESTING.md).

import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Connection, connect } from '../../src/connection.ts';
import { createPool, type Pool, type PoolOptions } from '../../src/pool.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database, saPassword } = serverConfig;
const TABLE = 'm82_pool';

/** Sessions the server has open for programs named `appName`. */
async function sessions(observer: Connection, appName: string): Promise<number> {
  const { rows } = await observer.query<[number]>(
    'select count(*) from master..sysprocesses where program_name = ?',
    [appName],
    { rowMode: 'array' },
  );
  return rows[0]?.[0] ?? -1;
}

/** Polls until a session of `appName` is running `cmd` (`sysprocesses.cmd`), for at most 10 s. */
async function waitForCommand(observer: Connection, appName: string, cmd: string): Promise<void> {
  for (const started = Date.now(); Date.now() - started < 10_000; ) {
    const { rows } = await observer.query<[string]>(
      'select cmd from master..sysprocesses where program_name = ?',
      [appName],
      { rowMode: 'array' },
    );
    if (rows.some(([running]) => running?.trim() === cmd)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`no session of ${appName} ran ${cmd} within 10 s`);
}

function pool(options: Partial<PoolOptions> = {}): { pool: Pool; appName: string } {
  // A name of its own, so the server's count is this pool's.
  const appName = `m82_${randomBytes(4).toString('hex')}`;
  return {
    pool: createPool({ host, port, user, password, database, appName, ...options }),
    appName,
  };
}

describeIntegration('createPool()', () => {
  let observer: Connection;

  beforeAll(async () => {
    observer = await connect({ host, port, user: 'sa', password: saPassword });
    const conn = await connect({ host, port, user, password, database });
    try {
      await conn.query(`if object_id('${TABLE}') is not null drop table ${TABLE}`);
      await conn.query(`create table ${TABLE} (id int not null primary key)`);
    } finally {
      await conn.close();
    }
  });

  afterAll(async () => {
    const conn = await connect({ host, port, user, password, database });
    try {
      await conn.query(`if object_id('${TABLE}') is not null drop table ${TABLE}`);
    } finally {
      await conn.close();
      await observer.close();
    }
  });

  it('runs 50 concurrent queries over at most 5 server sessions', async () => {
    const { pool: p, appName } = pool({ max: 5 });
    let most = 0;
    let finished = false;
    const watching = (async () => {
      while (!finished) most = Math.max(most, await sessions(observer, appName));
    })();
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        p.query<{ i: number }>(`select ${i} as i waitfor delay '00:00:00.020'`),
      ),
    );
    finished = true;
    expect(results.map((r) => r.rows[0]?.i)).toEqual(Array.from({ length: 50 }, (_, i) => i));
    expect(p.stats.total).toBe(5);
    expect(await sessions(observer, appName)).toBe(5);
    await watching;
    await p.end();
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThanOrEqual(5);
    expect(await sessions(observer, appName)).toBe(0);
  });

  it('rolls back a connection given back mid-transaction before it is used again', async () => {
    const { pool: p } = pool({ max: 1 });
    const conn = await p.acquire();
    const spid = conn.spid;
    await conn.beginTransaction();
    await conn.query(`insert ${TABLE} values (1)`);
    await conn.query('use master');
    await conn.release();
    const next = await p.acquire();
    expect(next.spid).toBe(spid);
    expect(next.inTransaction).toBe(false);
    expect(next.database).toBe(database);
    const { rows } = await next.query<[number, number]>(
      `select @@trancount, count(*) from ${TABLE}`,
      undefined,
      { rowMode: 'array' },
    );
    expect(rows).toEqual([[0, 0]]);
    await next.release();
    await p.end();
  });

  it("a transaction() still running when its connection is released can't commit the next holder's work", async () => {
    const { pool: p } = pool({ max: 1 });
    const a = await p.acquire();
    const stale = a
      .transaction(async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
      })
      .catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await a.release();
    const b = await p.acquire();
    await b.beginTransaction();
    await b.query(`insert ${TABLE} values (42)`);
    expect(await stale).toMatchObject({ code: 'ECLOSED' });
    expect(b.inTransaction).toBe(true);
    await b.rollback();
    const { rows } = await b.query(`select count(*) as n from ${TABLE}`);
    expect(rows).toEqual([{ n: 0 }]);
    await b.release();
    await p.end();
  });

  it('times out an acquire when every connection is in use', async () => {
    const { pool: p } = pool({ max: 1, acquireTimeoutMs: 200 });
    const held = await p.acquire();
    const started = performance.now();
    await expect(p.acquire()).rejects.toMatchObject({ code: 'EPOOL_TIMEOUT' });
    expect(performance.now() - started).toBeGreaterThanOrEqual(190);
    await held.release();
    await p.end();
  });

  it('end() waits for the work in flight, then closes every connection', async () => {
    const { pool: p, appName } = pool({ max: 3 });
    const running = p.query<{ v: number }>("waitfor delay '00:00:01' select 7 as v");
    // Until the query runs: end() refuses a caller still waiting for its
    // connection to open, and a fixed pause raced that on a slow server.
    await waitForCommand(observer, appName, 'WAITFOR');
    expect(await sessions(observer, appName)).toBe(1);
    await p.end();
    expect((await running).rows).toEqual([{ v: 7 }]);
    expect(await sessions(observer, appName)).toBe(0);
    await expect(p.query('select 1')).rejects.toMatchObject({ code: 'ECLOSED' });
  });

  it("'connectionError': an onRelease that throws; each acquire is then a new login (#100)", async () => {
    const bug = new Error('onRelease bug');
    const { pool: p } = pool({
      max: 1,
      onRelease: async () => {
        throw bug;
      },
    });
    const events: unknown[] = [];
    p.on('connectionError', (event) => events.push(event));
    const spids = new Set<number>();
    for (let i = 0; i < 3; i++) {
      const conn = await p.acquire();
      spids.add(conn.spid);
      await conn.release();
    }
    expect(spids.size).toBe(3);
    expect(events).toEqual([
      { error: bug, phase: 'onRelease' },
      { error: bug, phase: 'onRelease' },
      { error: bug, phase: 'onRelease' },
    ]);
    await p.end();
  });

  it('replaces a connection the server killed while idle', async () => {
    const { pool: p } = pool({ max: 1 });
    const events: { phase: string }[] = [];
    p.on('connectionError', (event) => events.push(event));
    const conn = await p.acquire();
    const spid = conn.spid;
    await conn.release();
    await observer.query(`kill ${spid}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const { rows } = await p.query<{ spid: number }>('select @@spid as spid');
    expect(rows[0]?.spid).not.toBe(spid);
    expect(events.map((e) => e.phase)).toEqual(['idle']);
    await p.end();
  });

  it('transaction() commits on a connection of its own', async () => {
    const { pool: p } = pool({ max: 2 });
    await p.transaction(async (tx) => {
      await tx.query(`insert ${TABLE} values (2)`);
    });
    const { rows } = await p.query(`select id from ${TABLE} where id = 2`);
    expect(rows).toEqual([{ id: 2 }]);
    await p.query(`delete ${TABLE}`);
    await p.end();
  });
});
