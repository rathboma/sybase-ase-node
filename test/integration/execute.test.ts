// conn.execute() against the live server (M6.1): events in order with the
// result-set boundaries, errors, leaving the loop early, and a 1M-row
// result streamed to a slow reader in bounded memory.

import { afterEach, expect, it } from 'vitest';
import { type Connection, connect } from '../../src/connection.ts';
import { ServerError } from '../../src/errors.ts';
import { createPool } from '../../src/pool.ts';
import type { ResultEvent } from '../../src/result.ts';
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

/** At least a million rows: master's numbers 0-2047, crossed with themselves. */
const MILLION =
  "select top 1000000 a.number as a, b.number as b, 'row of the cross join' as filler " +
  "from master..spt_values a, master..spt_values b where a.type = 'P' and b.type = 'P'";

/** A shorthand for an event: `columns 0 [a]`, `row 0`, `done 2`, `message 0: hi`... */
function outline(event: ResultEvent<unknown>): string {
  switch (event.kind) {
    case 'columns':
      return `columns ${event.resultSet} [${event.columns.map((c) => c.name).join(',')}]`;
    case 'row':
      return `row ${event.resultSet}`;
    case 'done':
      return `done${event.rowCount === undefined ? '' : ` ${event.rowCount}`}${event.error ? ' error' : ''}${event.more ? '' : ' final'}`;
    case 'message':
      return `message ${event.message.number}: ${event.message.message.trim()}`;
    case 'returnStatus':
      return `returnStatus ${event.value}`;
  }
}

describeIntegration('execute()', () => {
  it('a batch: each result set’s columns, rows and done, messages between them', async () => {
    const conn = await connection();
    const events: string[] = [];
    const rows: unknown[] = [];
    const execution = conn.execute(
      "select 1 as a union all select 2 print 'between' select 'x' as b, 3 as c where 1 = 0 " +
        "select number as n from master..spt_values where type = 'P' and number < 3 order by number",
      undefined,
      { rowMode: 'array' },
    );
    for await (const event of execution) {
      events.push(outline(event));
      if (event.kind === 'row') rows.push(event.row);
    }
    expect(events).toEqual([
      'columns 0 [a]',
      'row 0',
      'row 0',
      'done 2',
      'message 0: between',
      'done',
      'columns 1 [b,c]',
      'done 0',
      'columns 2 [n]',
      'row 2',
      'row 2',
      'row 2',
      'done 3 final',
    ]);
    expect(rows).toEqual([[1], [2], [0], [1], [2]]);
    // The events carried the print: iterating them keeps the errors only.
    expect(execution.messages).toEqual([]);
  });

  it('an error: a message event in place, the loop throws after the last event', async () => {
    const conn = await connection();
    const events: string[] = [];
    const error = await (async () => {
      for await (const event of conn.execute(
        "select 1 as a raiserror 50001 'stop here' select 2 as b",
      )) {
        events.push(outline(event));
      }
    })().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(events).toEqual([
      'columns 0 [a]',
      'row 0',
      'done 1',
      'message 50001: stop here',
      'done error',
      'columns 1 [b]',
      'row 1',
      'done 1 final',
    ]);
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ number: 50001, partial: undefined });
    expect((await conn.query('select 1 as one')).rows).toEqual([{ one: 1 }]);
  });

  it("errors: 'report': query() keeps every result set around the error", async () => {
    const conn = await connection();
    const result = await conn.query(
      "select 1 as a raiserror 50001 'stop here' select 2 as b",
      undefined,
      { errors: 'report' },
    );
    expect(result.resultSets.map((s) => s.rows)).toEqual([[{ a: 1 }], [{ b: 2 }]]);
    expect(result.messages).toEqual([
      expect.objectContaining({ number: 50001, severity: 16, message: 'stop here' }),
    ]);
  });

  it('break out of a large result: the next request on the connection gets its own answer', async () => {
    const conn = await connection();
    let seen = 0;
    for await (const _ of conn.execute(MILLION, undefined, { highWaterMark: 100 }).rows()) {
      if (++seen === 10) break;
    }
    expect(seen).toBe(10);
    const { rows } = await conn.query('select @@spid as spid, db_name() as db');
    expect(rows).toEqual([{ spid: conn.spid, db: database }]);
    expect(conn.state).toBe('ready');
  });

  it('a million rows to a slow reader: memory stays bounded', async () => {
    const conn = await connection();
    const before = process.memoryUsage().rss;
    let peak = before;
    let count = 0;
    let previous = -1;
    let ordered = true;
    for await (const row of conn.execute(MILLION, undefined, { rowMode: 'array' }).rows()) {
      const [a, b] = row as [number, number];
      // Within each outer row the inner numbers ascend, as the scan reads them.
      if (b !== 0 && b !== previous + 1) ordered = false;
      previous = b;
      if (a < 0) ordered = false;
      count++;
      if (count % 5000 === 0) {
        // Slower than the server: the socket has to wait for us.
        await new Promise((resolve) => setTimeout(resolve, 1));
        peak = Math.max(peak, process.memoryUsage().rss);
      }
    }
    expect(count).toBe(1_000_000);
    expect(ordered).toBe(true);
    expect((peak - before) / 2 ** 20).toBeLessThan(50);
  }, 120_000);
});

describeIntegration('teardown with an execution left unread (D50), live', () => {
  const BIG = 'select a.id, b.id from sysobjects a, sysobjects b, sysobjects c';
  const options = { host, port, user, password, database };

  it('close() cancels it and resolves; reading it then fails with ECLOSED', async () => {
    const conn = await connect(options);
    const execution = conn.execute(BIG);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = performance.now();
    await conn.close();
    expect(performance.now() - started).toBeLessThan(5000);
    expect(conn.state).toBe('closed');
    await expect(execution.collect()).rejects.toMatchObject({ code: 'ECLOSED' });
  });

  it('await using closes it too, after an error in the scope', async () => {
    const run = async (): Promise<void> => {
      await using conn = await connect(options);
      conn.execute(BIG);
      await new Promise((resolve) => setTimeout(resolve, 300));
      throw new Error('app error');
    };
    await expect(run()).rejects.toThrow('app error');
  });

  it('close() waits for an execution being read slowly, and for a running request', async () => {
    const conn = await connect(options);
    const execution = conn.execute(
      'select top 3000 a.id from sysobjects a, sysobjects b, sysobjects c',
      undefined,
      {
        highWaterMark: 10,
      },
    );
    let count = 0;
    const reading = (async () => {
      for await (const _ of execution.rows()) {
        if (++count % 200 === 0) await new Promise((resolve) => setTimeout(resolve, 10));
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const slow = conn.query("waitfor delay '00:00:01' select 7 as v");
    await conn.close();
    await reading;
    expect(count).toBe(3000);
    expect((await slow).rows).toEqual([{ v: 7 }]);
  });

  it('pool.end() in the same tick as pool.execute() cancels it too', async () => {
    const pool = createPool({ ...options, max: 1 });
    await pool.query('select 1');
    const execution = pool.execute(BIG);
    await pool.end();
    await expect(execution.collect()).rejects.toMatchObject({ code: 'ECLOSED' });
  });

  it('pool.end() cancels a pool.execute() left unread', async () => {
    const pool = createPool({ ...options, max: 1 });
    const execution = pool.execute(BIG);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = performance.now();
    await pool.end();
    expect(performance.now() - started).toBeLessThan(5000);
    await expect(execution.collect()).rejects.toMatchObject({ code: 'ECLOSED' });
  });
});
