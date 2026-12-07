// Cancel, timeouts and ping against the live server (M6.2, docs/protocol/03
// §8): the attention stops what the server is doing, and the connection
// answers the next request with that request's own response, whatever the
// server made of the attention (03 §8.4).

import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { type Connection, type ConnectOptions, connect } from '../../src/index.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database, saPassword } = serverConfig;
const AS_TEST_USER: ConnectOptions = { host, port, user, password, database };

const open: Connection[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

async function connection(options: Partial<ConnectOptions> = {}): Promise<Connection> {
  const conn = await connect({ ...AS_TEST_USER, ...options });
  open.push(conn);
  return conn;
}

/** The code of what `promise` rejects with, or `done` when it resolves. */
function outcome(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => 'done',
    (error: { code?: string }) => error.code ?? String(error),
  );
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const WAIT = "waitfor delay '00:01:00'";

/** Some 400 000 rows of about 60 bytes: far more than the server sends before it hears a cancel. */
const ROWS =
  "select a.number as a, b.number as b, 'row of the cross join, padded out a little' as filler " +
  "from master..spt_values a, master..spt_values b where a.type = 'P' and b.type = 'P' " +
  'and a.number < 200';

/** A statement of some 40 packets, which selects nothing. */
const BIG = `select 1 where 1 = 0${` and '${'x'.repeat(1000)}' = '${'x'.repeat(1000)}'`.repeat(40)}`;

const PROCEDURE = 'cancel_test_p';

let marker = 1000;

/**
 * The connection is in step: a request gets its own response. Asked three
 * ways in turn, as a cancel can leave the server throwing away the next
 * language command only (15.7).
 */
async function expectInStep(conn: Connection, way = marker): Promise<void> {
  const m = marker++;
  if (way % 3 === 0) {
    expect((await conn.query(`select ${m} as m`)).rows).toEqual([{ m }]);
  } else if (way % 3 === 1) {
    const result = await conn.callProcedure(PROCEDURE, [m]);
    expect([result.returnStatus, result.rows]).toEqual([m, [{ m }]]);
  } else {
    expect((await conn.query('select ? as m', [m])).rows).toEqual([{ m }]);
  }
  expect(conn.state).toBe('ready');
}

describeIntegration('cancel, live', () => {
  beforeAll(async () => {
    const conn = await connect(AS_TEST_USER);
    await conn.query(`if object_id('${PROCEDURE}') is not null drop procedure ${PROCEDURE}`);
    await conn.query(
      `create procedure ${PROCEDURE} @m int, @wait int = 0, @pad varchar(16000) = null as ` +
        "if @wait = 1 waitfor delay '00:01:00' select @m as m return @m",
    );
    await conn.close();
  });

  afterAll(async () => {
    const conn = await connect(AS_TEST_USER);
    await conn.query(`if object_id('${PROCEDURE}') is not null drop procedure ${PROCEDURE}`);
    await conn.close();
  });

  it('a signal cancels a waitfor within a second, and the connection goes on', async () => {
    const conn = await connection();
    const controller = new AbortController();
    const queried = conn.query(`select 1 as before ${WAIT} select 2 as after`, undefined, {
      signal: controller.signal,
    });
    await sleep(200);
    expect(conn.state).toBe('busy');
    const aborted = Date.now();
    controller.abort();
    const error = await queried.catch((thrown: unknown) => thrown);
    expect(Date.now() - aborted).toBeLessThan(1000);
    expect(error).toMatchObject({ code: 'ECANCEL', message: 'the request was aborted' });
    expect(conn.state).toBe('ready');
    expect((await conn.query('select 1 as one')).rows).toEqual([{ one: 1 }]);
  });

  it('execution.cancel() and conn.cancel() do the same', async () => {
    const conn = await connection();
    const execution = conn.execute(WAIT);
    const collected = outcome(execution.collect());
    await sleep(100);
    await execution.cancel();
    expect(await collected).toBe('ECANCEL');
    await expectInStep(conn);

    const queried = outcome(conn.query(WAIT));
    await sleep(100);
    await conn.cancel();
    expect(await queried).toBe('ECANCEL');
    await expectInStep(conn);
    // Nothing in flight: nothing to cancel, and nothing sent.
    await conn.cancel();
    await expectInStep(conn);
  });

  it('leaving a for await loop stops a large result on the server', async () => {
    let received = 0;
    const conn = await connection({
      debug: (event) => {
        if (event.kind === 'packet' && event.dir === 's2c') received += 1;
      },
    });
    received = 0;
    let seen = 0;
    for await (const _ of conn.execute(ROWS, undefined, { highWaterMark: 100 }).rows()) {
      if (++seen === 10) break;
    }
    expect(seen).toBe(10);
    await expectInStep(conn, 0);
    // The whole result is some 13 000 packets: the server stopped long before.
    expect(received).toBeLessThan(2000);
  });

  it('cancels an execution that had stopped reading (backpressure)', async () => {
    const conn = await connection();
    const execution = conn.execute(ROWS, undefined, { highWaterMark: 10 });
    const rows = execution.rows();
    await rows.next();
    // Long enough for the driver to stop reading, and for the server to wait on it.
    await sleep(300);
    await execution.cancel();
    expect(await outcome(rows.next())).toBe('ECANCEL');
    await expectInStep(conn);
  });

  it('a timeout cancels the request with ETIMEOUT, and the connection stays usable', async () => {
    const conn = await connection();
    const started = Date.now();
    const error = await conn.query(WAIT, undefined, { timeoutMs: 300 }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: 'ETIMEOUT',
      message: 'the request took over 300 ms and was cancelled',
    });
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(290);
    expect(took).toBeLessThan(2000);
    await expectInStep(conn);

    // The connection's default, for a procedure call.
    const bounded = await connection({ requestTimeoutMs: 300 });
    expect(await outcome(bounded.callProcedure(PROCEDURE, [1, 1]))).toBe('ETIMEOUT');
    await expectInStep(bounded);
    // And a request that is quick enough is left alone.
    expect((await bounded.query('select 1 as one')).rows).toEqual([{ one: 1 }]);
  });

  it("a slow reader isn't timed out: the clock counts the server's time (D51)", async () => {
    const conn = await connection({ requestTimeoutMs: 300 });
    // Some 3000 rows or more, many packets: the server waits on TCP while we don't read.
    const some = `${ROWS.replace('a.number < 200', 'a.number < 3')}`;
    const execution = conn.execute(some, undefined, { highWaterMark: 10 });
    await sleep(1000);
    let rows = 0;
    for await (const _ of execution.rows()) {
      if (++rows % 1000 === 0) await sleep(400);
    }
    expect(rows).toBeGreaterThanOrEqual(3000);
    await expectInStep(conn);

    // The server's own time still counts, before and after the pause.
    const started = Date.now();
    const stalled = conn.execute(`${some} ${WAIT}`, undefined, { highWaterMark: 10 });
    await sleep(1000);
    let read = 0;
    const error = await (async () => {
      for await (const _ of stalled.rows()) read += 1;
    })().catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'ETIMEOUT' });
    expect(read).toBeGreaterThan(10);
    // Past the 1000 ms pause: the old rule would have run out within it.
    expect(Date.now() - started).toBeGreaterThanOrEqual(1100);
    await expectInStep(conn);
  });

  it('statements that had finished stay done, and a transaction left open by a waitfor stays open', async () => {
    const conn = await connection();
    await conn.query('create table #cancel (i int)');
    const queried = outcome(
      conn.query(`begin tran insert #cancel values (1) ${WAIT} insert #cancel values (2)`),
    );
    await sleep(200);
    await conn.cancel();
    expect(await queried).toBe('ECANCEL');
    // Known by the time the request rejects.
    expect(conn.inTransaction).toBe(true);
    expect((await conn.query('select i from #cancel')).rows).toEqual([{ i: 1 }]);
    await conn.query('rollback');
    expect(conn.inTransaction).toBe(false);
    expect((await conn.query('select count(*) as n from #cancel')).rows).toEqual([{ n: 0 }]);
  });

  it('stopping DML inside a transaction rolls it back, and the error says so (03 §8.1)', async () => {
    const conn = await connection();
    await conn.query('create table #kept (i int) create table #work (i int)');
    await conn.query(
      "insert #work select number from master..spt_values where type = 'P' and number < 200",
    );
    // An update that takes seconds: for each row, a cross join that finds nothing.
    const slow =
      'update #work set i = i + 1 where not exists (select 1 from master..spt_values a, ' +
      "master..spt_values b where a.type = 'P' and b.type = 'P' and a.number + b.number = -1 " +
      'and a.number = #work.i)';
    await conn.query('begin tran insert #kept values (1)');
    const error = await conn.query(slow, undefined, { timeoutMs: 150 }).catch((e: unknown) => e);
    // As ASE did every time on both servers; a statement-only undo would leave it open.
    expect(error).toMatchObject({
      code: 'ETIMEOUT',
      message:
        'the request took over 150 ms and was cancelled; the transaction that was open has been rolled back',
    });
    expect(conn.inTransaction).toBe(false);
    const { rows } = await conn.query(
      'select @@trancount as tc, (select count(*) from #kept) as kept, (select count(*) from #work where i >= 200) as moved',
    );
    expect(rows).toEqual([{ tc: 0, kept: 0, moved: 0 }]);
    await expectInStep(conn);
  });

  it('cancelling a result of converted text values keeps the connection (03 §8.1)', async () => {
    // A client charset other than the server's makes the server convert
    // text: utf8 against 16.0's iso_1, iso_1 against 15.7's utf8. Cut short
    // in a converted value, the response no longer parses.
    const setup = await connection();
    const table = 'cancel_text_t';
    await setup.query(`if object_id('${table}') is not null drop table ${table}`);
    await setup.query(
      `create table ${table} (id int, t text null, v varchar(30) null, t2 text null)`,
    );
    const big = 'abcdefghij'.repeat(3000);
    for (let i = 0; i < 20; i++) {
      await setup.query(`insert ${table} values (?, ?, ?, ?)`, [i, big, `row ${i}`, big]);
    }
    try {
      for (const charset of ['utf8', 'iso_1']) {
        const conn = await connection({ charset });
        for (let i = 0; i < 12; i++) {
          let seen = 0;
          const sql = `select a.id, a.t, a.v, a.t2 from ${table} a, ${table} b`;
          for await (const _ of conn.execute(sql, undefined, { highWaterMark: 5 }).rows()) {
            if (++seen === 1 + i) break;
          }
          await expectInStep(conn, i);
        }
      }
    } finally {
      await setup.query(`drop table ${table}`);
    }
  });

  it('a cancel racing the end of the request: either outcome, and the connection in step', async () => {
    const conn = await connection();
    const outcomes = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const execution = conn.execute('select 1 as one');
      const collected = outcome(execution.collect());
      if (i % 3 === 1) await new Promise((resolve) => setImmediate(resolve));
      if (i % 3 === 2) await sleep(1);
      void execution.cancel();
      outcomes.add(await collected);
      await expectInStep(conn, i);
    }
    expect([...outcomes].sort()).toEqual(['ECANCEL', 'done']);
  });

  it('cancelled as soon as it is sent, the next request gets its own answer (03 §8.4)', async () => {
    // The attention then reaches the server while it still reads the
    // request, or before it has run anything: where ASE 15.7 sends a DONE
    // nobody asked for, or throws away the next language command, and 16.0
    // the next request of any kind.
    const conn = await connection();
    const pad = 'y'.repeat(15_000);
    const requests: ((signal: AbortSignal) => Promise<unknown>)[] = [
      (signal) => conn.query(BIG, undefined, { signal }),
      (signal) => conn.callProcedure(PROCEDURE, [1, 0, pad], { signal }),
      (signal) => conn.query('select ? as a, ? as b, ? as c', [pad, pad, pad], { signal }),
      (signal) => conn.query('select 1 as one', undefined, { signal }),
    ];
    for (let i = 0; i < 80; i++) {
      const controller = new AbortController();
      const request = requests[i % requests.length] as (signal: AbortSignal) => Promise<unknown>;
      const requested = outcome(request(controller.signal));
      if (i % 3 === 0) queueMicrotask(() => controller.abort());
      else if (i % 3 === 1) setImmediate(() => controller.abort());
      else setTimeout(() => controller.abort(), 1);
      expect(['ECANCEL', 'done']).toContain(await requested);
      await expectInStep(conn, i);
    }
  });

  it('cancelled in the middle of a result, time after time, the connection stays in step', async () => {
    const conn = await connection();
    for (let i = 0; i < 40; i++) {
      let seen = 0;
      const stop = 1 + i * 53;
      for await (const _ of conn.execute(ROWS, undefined, { highWaterMark: 50 }).rows()) {
        if (++seen === stop) break;
      }
      await expectInStep(conn, i);
    }
  });

  it('an aborted connect rejects at once', async () => {
    const aborted = await outcome(connect({ ...AS_TEST_USER, signal: AbortSignal.abort() }));
    expect(aborted).toBe('ECANCEL');

    for (const delay of [0, 1, 3]) {
      const controller = new AbortController();
      const connecting = connect({ ...AS_TEST_USER, signal: controller.signal });
      connecting.then((conn) => conn.destroy()).catch(() => {});
      await sleep(delay);
      const started = Date.now();
      controller.abort();
      // In progress: the TCP connect, the login or the setup batch.
      expect(['ECANCEL', 'done']).toContain(await outcome(connecting));
      expect(Date.now() - started).toBeLessThan(500);
    }
  });
});

describeIntegration('ping(), live', () => {
  it('is a round trip that runs no SQL: under noexec, and with no transaction in chained mode', async () => {
    const conn = await connection();
    await conn.ping();
    await conn.query('set noexec on');
    await conn.ping();
    await conn.query('set noexec off');
    await conn.query('set chained on');
    await conn.ping({ timeoutMs: 5000 });
    expect(conn.inTransaction).toBe(false);
    await conn.query('begin tran');
    await conn.ping();
    expect(conn.inTransaction).toBe(true);
    await conn.query('rollback');
    expect((await conn.query('select 1 as one')).rows).toEqual([{ one: 1 }]);
  });

  it('rejects once the server has ended the session', async () => {
    const victim = await connect(AS_TEST_USER);
    const closed = new Promise((resolve) => victim.once('close', resolve));
    const sa = await connection({ user: 'sa', password: saPassword, database: 'master' });
    await sa.query(`kill ${victim.spid}`, undefined, { errors: 'report' });
    await closed;
    expect(await outcome(victim.ping())).toBe('ECLOSED');
  });
});
