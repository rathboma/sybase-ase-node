// The pool's state machine (M8.2) over scripted servers, one per connection,
// that keep a session's transaction state (test/helpers/fake-transactions.ts):
// opening up to max, first come first served, the reset on release, the
// timeouts, validation, connections that close, and end().

import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { AseError } from '../../src/errors.ts';
import {
  createPool,
  type Pool,
  type PoolConnectionError,
  type PooledConnection,
  type PoolOptions,
} from '../../src/pool.ts';
import { DoneStatus } from '../../src/protocol/tokens/done.ts';
import { EnvChangeType } from '../../src/protocol/tokens/envchange.ts';
import { TokenCode } from '../../src/protocol/tokens/index.ts';
import { LoginStatus } from '../../src/protocol/tokens/loginack.ts';
import { sql } from '../../src/sql/statement.ts';
import { optionInfo, rejection, sent } from '../helpers/connections.ts';
import {
  type FakeServer,
  FakeServer as FakeServerClass,
  serverMessage,
} from '../helpers/fake-server.ts';
import {
  doneBytes,
  eedBytes,
  envChangeBytes,
  loginAckBytes,
  type ResultColumn,
  rowBytes,
  rowFmt2Bytes,
} from '../helpers/tokens.ts';

/** A successful login's response. */
function loginPackets(): Buffer[] {
  return serverMessage([
    envChangeBytes('le', EnvChangeType.DATABASE, 'master', 'master'),
    envChangeBytes('le', EnvChangeType.PACKET_SIZE, '2048'),
    loginAckBytes('le', LoginStatus.SUCCEED),
    doneBytes('le', DoneStatus.FINAL, 17),
  ]);
}

import { type TransactionalState, transactional } from '../helpers/fake-transactions.ts';

interface Made {
  readonly server: FakeServer;
  readonly state: TransactionalState;
}

/** A pool whose every connection is a new scripted server, kept in `made`. */
function fakePool(
  options: Partial<PoolOptions> = {},
  make: () => Made = () => transactional(),
): { pool: Pool; made: Made[] } {
  const made: Made[] = [];
  const pool = createPool({
    host: 'fake',
    user: 'u',
    socket: () => {
      const one = make();
      made.push(one);
      return one.server.socket();
    },
    ...options,
  });
  return { pool, made };
}

/** Which of `made` a connection talks to: the one that got its query. */
async function whichServer(conn: PooledConnection, made: readonly Made[]): Promise<number> {
  const marker = `select ${Math.random()}`;
  await conn.query(marker);
  return made.findIndex(({ server }) => sent(server).includes(marker));
}

describe('createPool()', () => {
  it.each<[string, Partial<PoolOptions>, RegExp]>([
    ['a max of 0', { max: 0 }, /max must be an integer from 1/],
    ['a min over max', { max: 2, min: 3 }, /min must be an integer from 0 to 2, not 3/],
    ['a negative acquire timeout', { acquireTimeoutMs: -1 }, /acquireTimeoutMs/],
    [
      'an unknown validation',
      { validate: 'always' as never },
      /validate must be one of never, onAcquire/,
    ],
    ['an unknown release mode', { onRelease: 'reset' as never }, /onRelease must be/],
    ['a signal', { signal: AbortSignal.abort() } as never, /signal is not a pool option/],
    ['a newPassword', { newPassword: 'x' } as never, /newPassword is not a pool option/],
    ['a bad connect option', { port: 0 }, /port must be/],
  ])('refuses %s', (_, options, message) => {
    expect(() => createPool({ host: 'fake', user: 'u', ...options })).toThrow(message);
  });

  it('opens nothing until asked, unless min says so', async () => {
    const lazy = fakePool();
    expect(lazy.pool.stats).toEqual({ total: 0, idle: 0, busy: 0, pending: 0 });
    const eager = fakePool({ min: 2 });
    expect(eager.pool.stats.total).toBe(2);
    await sleep(20);
    expect(eager.pool.stats).toEqual({ total: 2, idle: 2, busy: 0, pending: 0 });
    await Promise.all([lazy.pool.end(), eager.pool.end()]);
  });
});

describe('acquire() and release()', () => {
  it('opens connections up to max, then serves waiters first come first served', async () => {
    const { pool, made } = fakePool({ max: 2 });
    const a = await pool.acquire();
    const b = await pool.acquire();
    expect(pool.stats).toEqual({ total: 2, idle: 0, busy: 2, pending: 0 });
    const order: string[] = [];
    const c = pool.acquire().then((conn) => {
      order.push('c');
      return conn;
    });
    const d = pool.acquire().then((conn) => {
      order.push('d');
      return conn;
    });
    await sleep(10);
    expect(pool.stats.pending).toBe(2);
    expect(made).toHaveLength(2);
    const aServer = await whichServer(a, made);
    await a.release();
    const third = await c;
    expect(await whichServer(third, made)).toBe(aServer);
    await b.release();
    await (await d).release();
    await third.release();
    expect(order).toEqual(['c', 'd']);
    expect(made).toHaveLength(2);
    expect(pool.stats).toEqual({ total: 2, idle: 2, busy: 0, pending: 0 });
    await pool.end();
  });

  it('hands out the connection given back last', async () => {
    const { pool, made } = fakePool();
    const a = await pool.acquire();
    const b = await pool.acquire();
    const bServer = await whichServer(b, made);
    await a.release();
    await b.release();
    const next = await pool.acquire();
    expect(await whichServer(next, made)).toBe(bServer);
    await next.release();
    await pool.end();
  });

  it("shows its session's loginMessages, to every holder", async () => {
    const said = (statement: string): Buffer[] | undefined =>
      statement === "print 'opened'"
        ? [
            eedBytes('le', { number: 0, severity: 10, message: 'opened', sqlState: '' }),
            doneBytes('le'),
          ]
        : undefined;
    const { pool } = fakePool({ max: 1, session: { init: "print 'opened'" } }, () =>
      transactional(undefined, { extra: said }),
    );
    const first = await pool.acquire();
    expect(first.loginMessages.map((m) => m.message)).toEqual(['opened']);
    await first.release();
    const second = await pool.acquire();
    expect(second.loginMessages.map((m) => m.message)).toEqual(['opened']);
    await second.release();
    await pool.end();
  });

  it('end() cancels a pool.execute() left unread, and resolves (D50)', async () => {
    const A: ResultColumn[] = [{ name: 'a', type: 'int' }];
    const many = (statement: string): Buffer[] | undefined =>
      statement === 'select 3000'
        ? [
            rowFmt2Bytes('le', A),
            ...Array.from({ length: 3000 }, (_, i) => rowBytes('le', A, [i])),
            doneBytes('le', DoneStatus.COUNT, 3000),
          ]
        : undefined;
    const { pool, made } = fakePool({ max: 1 }, () => transactional(undefined, { extra: many }));
    const execution = pool.execute('select 3000', undefined, { highWaterMark: 10 });
    while (made[0]?.server.stream.isPaused() !== true) await sleep(1);
    await pool.end();
    expect(sent(made[0]?.server as FakeServer).slice(-3)).toEqual(['ATTN', 'SYNC 1', 'LOGOUT']);
    expect(await rejection(execution.collect())).toMatchObject({
      code: 'ECLOSED',
      message: 'the pool was ended before this execution was read',
    });
  });

  it.each([
    ['left unread', false],
    ['dropped part-way', true],
  ])('release() cancels an execute() %s, and the slot comes back', async (_, started) => {
    const A: ResultColumn[] = [{ name: 'a', type: 'int' }];
    const many = (statement: string): Buffer[] | undefined =>
      statement === 'select 3000'
        ? [
            rowFmt2Bytes('le', A),
            ...Array.from({ length: 3000 }, (_, i) => rowBytes('le', A, [i])),
            doneBytes('le', DoneStatus.COUNT, 3000),
          ]
        : undefined;
    const { pool, made } = fakePool({ max: 1 }, () => transactional(undefined, { extra: many }));
    const conn = await pool.acquire();
    const execution = conn.execute('select 3000', undefined, { highWaterMark: 10 });
    const rows = execution.rows()[Symbol.asyncIterator]();
    if (started) await rows.next();
    while (made[0]?.server.stream.isPaused() !== true) await sleep(1);
    await conn.release();
    expect(sent(made[0]?.server as FakeServer)).toContain('ATTN');
    expect(await rejection(drain(rows))).toMatchObject({
      code: 'ECLOSED',
      message: 'the connection was released before this execution was read',
    });
    // The slot is free: the next holder gets the same session.
    expect((await pool.query('select 1')).rowCounts).toBeDefined();
    expect(made).toHaveLength(1);
    await pool.end();
  });

  it('end() in the same tick as pool.execute() cancels it too', async () => {
    const A: ResultColumn[] = [{ name: 'a', type: 'int' }];
    const many = (statement: string): Buffer[] | undefined =>
      statement === 'select 3000'
        ? [
            rowFmt2Bytes('le', A),
            ...Array.from({ length: 3000 }, (_, i) => rowBytes('le', A, [i])),
            doneBytes('le', DoneStatus.COUNT, 3000),
          ]
        : undefined;
    const { pool } = fakePool({ max: 1 }, () => transactional(undefined, { extra: many }));
    await pool.query('select 1'); // an idle member, handed over at once
    const execution = pool.execute('select 3000', undefined, { highWaterMark: 10 });
    await pool.end();
    expect(await rejection(execution.collect())).toMatchObject({ code: 'ECLOSED' });
  });

  it('a released connection can no longer be used, and releasing again does nothing', async () => {
    const { pool, made } = fakePool();
    const conn = await pool.acquire();
    expect(conn.state).toBe('ready');
    const released = conn.release();
    expect(conn.release()).toBe(released);
    await released;
    expect(conn.state).toBe('closed');
    const error = await rejection(conn.query('select 1'));
    expect(error).toMatchObject({ code: 'ECLOSED' });
    expect(error.message).toContain('released');
    await expect(conn.ping()).rejects.toMatchObject({ code: 'ECLOSED' });
    await expect(conn.beginTransaction()).rejects.toMatchObject({ code: 'ECLOSED' });
    await expect(conn.cancel()).resolves.toBeUndefined();
    // Closing or destroying it doesn't touch the connection, which is the pool's again.
    await conn.close();
    conn.destroy();
    expect(pool.stats).toEqual({ total: 1, idle: 1, busy: 0, pending: 0 });
    const again = await pool.acquire();
    expect(again).not.toBe(conn);
    expect(await whichServer(again, made)).toBe(0);
    await again.release();
    await pool.end();
  });

  it('await using gives the connection back', async () => {
    const { pool } = fakePool();
    {
      await using conn = await pool.acquire();
      await conn.query('select 1');
      expect(pool.stats.busy).toBe(1);
    }
    expect(pool.stats).toMatchObject({ idle: 1, busy: 0 });
    await pool.end();
  });

  it('rolls back a transaction left open before handing the connection out again', async () => {
    const { pool, made } = fakePool({ max: 1 });
    const conn = await pool.acquire();
    await conn.beginTransaction();
    await conn.query('insert t values (1)');
    const next = pool.acquire();
    await conn.release();
    const state = made[0]?.state as TransactionalState;
    expect(state.trancount).toBe(0);
    const reused = await next;
    expect(reused.inTransaction).toBe(false);
    expect(sent(made[0]?.server as FakeServer)).toEqual([
      'begin tran',
      'insert t values (1)',
      'rollback tran',
    ]);
    await reused.release();
    await pool.end();
  });

  it('puts the isolation level back after a transaction that set its own and never ended', async () => {
    const { pool, made } = fakePool();
    const conn = await pool.acquire();
    await conn.beginTransaction({ isolationLevel: 3 });
    await conn.query('deadlock').catch(noop);
    expect(conn.inTransaction).toBe(false);
    await conn.release();
    expect(made[0]?.state.isolation).toBe(1);
    expect(sent(made[0]?.server as FakeServer).at(-1)).toBe(
      'rollback tran\nset transaction isolation level 1',
    );
    await pool.end();
  });

  it('goes back to its database after a use, and sends nothing when nothing changed', async () => {
    const { pool, made } = fakePool();
    const conn = await pool.acquire();
    await conn.query('select 1');
    await conn.release();
    expect(sent(made[0]?.server as FakeServer)).toEqual(['select 1']);
    const again = await pool.acquire();
    await again.query('use [other db]');
    expect(again.database).toBe('other db');
    await again.release();
    expect(sent(made[0]?.server as FakeServer).at(-1)).toBe('use [master]');
    expect(made[0]?.state.database).toBe('master');
    await pool.end();
  });

  it("onRelease: 'none' leaves the session as it is", async () => {
    const { pool, made } = fakePool({ onRelease: 'none' });
    const conn = await pool.acquire();
    await conn.beginTransaction();
    await conn.release();
    expect(made[0]?.state.trancount).toBe(1);
    expect(sent(made[0]?.server as FakeServer)).toEqual(['begin tran']);
    await pool.end();
  });

  it('onRelease as a function runs after the rollback, with a connection usable only meanwhile', async () => {
    let kept: PooledConnection | undefined;
    const { pool, made } = fakePool({
      onRelease: async (conn) => {
        kept = conn;
        expect(conn.inTransaction).toBe(false);
        await conn.query('drop table #scratch');
      },
    });
    const conn = await pool.acquire();
    await conn.beginTransaction();
    await conn.release();
    expect(sent(made[0]?.server as FakeServer)).toEqual([
      'begin tran',
      'rollback tran',
      'drop table #scratch',
    ]);
    await expect(kept?.query('select 1')).rejects.toMatchObject({ code: 'ECLOSED' });
    expect(pool.stats.idle).toBe(1);
    await pool.end();
  });

  it('closes a connection it could not reset, and opens another when needed', async () => {
    const { pool, made } = fakePool({
      onRelease: async () => {
        throw new Error('reset failed');
      },
    });
    const conn = await pool.acquire();
    await conn.release();
    expect(pool.stats.total).toBe(0);
    expect(made[0]?.server.stream.destroyed).toBe(true);
    const next = await pool.acquire();
    expect(made).toHaveLength(2);
    await next.release();
    await pool.end();
  });

  it('rejects with EPOOL_TIMEOUT when no connection comes free in time', async () => {
    const { pool } = fakePool({ max: 1, acquireTimeoutMs: 30 });
    const held = await pool.acquire();
    const error = await rejection(pool.acquire());
    expect(error).toBeInstanceOf(AseError);
    expect(error).toMatchObject({ code: 'EPOOL_TIMEOUT' });
    expect(error.message).toContain('within 30 ms (1 of at most 1 in use');
    expect(pool.stats.pending).toBe(0);
    await held.release();
    await pool.end();
  });

  it('stops waiting when the signal aborts, at once if it already has', async () => {
    const { pool } = fakePool({ max: 1 });
    const held = await pool.acquire();
    const controller = new AbortController();
    const waiting = pool.acquire({ signal: controller.signal });
    controller.abort('enough');
    const error = await rejection(waiting);
    expect(error).toMatchObject({ code: 'ECANCEL', cause: 'enough' });
    await expect(pool.acquire({ signal: AbortSignal.abort() })).rejects.toMatchObject({
      code: 'ECANCEL',
    });
    expect(pool.stats.pending).toBe(0);
    await held.release();
    // The connection given back went idle: nobody waits for it.
    expect(pool.stats.idle).toBe(1);
    await pool.end();
  });

  it('a failure to open a connection rejects the longest waiting caller with it', async () => {
    let attempts = 0;
    const pool = createPool({
      host: 'fake',
      user: 'u',
      socket: () => {
        attempts += 1;
        return Promise.reject(new Error('refused'));
      },
    });
    const [a, b] = await Promise.all([rejection(pool.acquire()), rejection(pool.acquire())]);
    expect(a).toMatchObject({ code: 'ECONNECT' });
    expect(b).toMatchObject({ code: 'ECONNECT' });
    expect(attempts).toBe(2);
    expect(pool.stats).toEqual({ total: 0, idle: 0, busy: 0, pending: 0 });
    await pool.end();
  });

  it('forgets a connection that closes while idle, and opens another', async () => {
    const { pool, made } = fakePool();
    const conn = await pool.acquire();
    await conn.release();
    made[0]?.server.send([], true);
    await sleep(10);
    expect(pool.stats.total).toBe(0);
    const next = await pool.acquire();
    expect(made).toHaveLength(2);
    expect(await whichServer(next, made)).toBe(1);
    await next.release();
    await pool.end();
  });

  it('tells the holder of a connection that closes, and frees its place for a waiter', async () => {
    const { pool, made } = fakePool({ max: 1 });
    const conn = await pool.acquire();
    const closed = new Promise((resolve) => conn.once('close', resolve));
    const waiting = pool.acquire();
    made[0]?.server.send([], true);
    expect(await closed).toMatchObject({ code: 'ECLOSED' });
    const next = await waiting;
    expect(await whichServer(next, made)).toBe(1);
    await conn.release();
    await next.release();
    expect(pool.stats.total).toBe(1);
    await pool.end();
  });

  it('hears of a close only after replacing the connection, so a listener that throws can’t stop that', async () => {
    const { pool, made } = fakePool({ max: 1 });
    const conn = await pool.acquire();
    const waiting = pool.acquire();
    // A throw here would escape to the socket's close handler: what matters
    // is that the pool has done its part before the listener runs.
    const seen = new Promise((resolve) => conn.once('close', () => resolve(pool.stats)));
    made[0]?.server.send([], true);
    expect(await seen).toMatchObject({ total: 1, pending: 1 });
    const next = await waiting;
    expect(await whichServer(next, made)).toBe(1);
    await next.release();
    await pool.end();
  });

  it('a pooled connection closed by its holder is forgotten', async () => {
    const { pool } = fakePool();
    const conn = await pool.acquire();
    await conn.close();
    expect(pool.stats.total).toBe(0);
    await conn.release();
    await pool.end();
  });

  it("validate: 'onAcquire' pings an idle connection first, and passes over one that fails", async () => {
    let pings = 0;
    const { pool, made } = fakePool({ validate: 'onAcquire' }, () =>
      transactional(undefined, {
        login: {
          ping: (option) => {
            pings += 1;
            // The second gets an empty message: a protocol error, which closes the connection.
            return pings === 2 ? [[]] : [optionInfo(option)];
          },
        },
      }),
    );
    const first = await pool.acquire();
    // A fresh connection isn't pinged.
    expect(pings).toBe(0);
    await first.release();
    const second = await pool.acquire();
    expect(pings).toBe(1);
    await second.release();
    const third = await pool.acquire();
    expect(made).toHaveLength(2);
    expect(await whichServer(third, made)).toBe(1);
    await third.release();
    await pool.end();
  });

  it('closes idle connections beyond min after idleTimeoutMs', async () => {
    const { pool } = fakePool({ min: 1, idleTimeoutMs: 30 });
    const [a, b, c] = await Promise.all([pool.acquire(), pool.acquire(), pool.acquire()]);
    await Promise.all([a.release(), b.release(), c.release()]);
    expect(pool.stats.idle).toBe(3);
    await sleep(80);
    expect(pool.stats).toEqual({ total: 1, idle: 1, busy: 0, pending: 0 });
    await pool.end();
  });

  it('closes connections older than maxLifetimeMs, when idle and when given back', async () => {
    const { pool, made } = fakePool({ maxLifetimeMs: 40, idleTimeoutMs: 0 });
    const a = await pool.acquire();
    await a.release();
    await sleep(70);
    expect(pool.stats.total).toBe(0);
    const b = await pool.acquire();
    await sleep(50);
    await b.release();
    // It counts against max until its logout is over.
    expect(pool.stats).toMatchObject({ total: 1, idle: 0, busy: 0 });
    await sleep(10);
    expect(pool.stats.total).toBe(0);
    expect(made).toHaveLength(2);
    await pool.end();
  });
});

describe('what the review found (M8)', () => {
  it("a transaction() still running when its connection is released can't touch the next holder's", async () => {
    const { pool, made } = fakePool({ max: 1 });
    const a = await pool.acquire();
    const stale = a
      .transaction(async () => {
        await sleep(40);
        return 'a';
      })
      .catch((e: unknown) => e);
    await sleep(10);
    await a.release();
    const b = await pool.acquire();
    await b.beginTransaction();
    await b.query('insert t values (42)');
    expect(await stale).toMatchObject({ code: 'ECLOSED' });
    // A's commit never went out: B's transaction is still B's.
    expect(made[0]?.state.trancount).toBe(1);
    expect(b.inTransaction).toBe(true);
    expect(sent(made[0]?.server as FakeServer)).toEqual([
      'begin tran',
      'rollback tran',
      'begin tran',
      'insert t values (42)',
    ]);
    await b.rollback();
    await b.release();
    await pool.end();
  });

  it('a released handle shows what it had, not what the next holder does', async () => {
    const { pool } = fakePool({ max: 1 });
    const a = await pool.acquire();
    await a.release();
    const b = await pool.acquire();
    await b.beginTransaction();
    expect(b.inTransaction).toBe(true);
    expect(a.inTransaction).toBe(false);
    expect(a.database).toBe('master');
    await b.release();
    await pool.end();
  });

  it('pool.execute() gives its connection back once the response is in, read or not', async () => {
    const { pool } = fakePool({ max: 1 });
    const unread = pool.execute('select 1');
    await sleep(20);
    expect(pool.stats).toMatchObject({ idle: 1, busy: 0 });
    await pool.query('select 2');
    // What it returned is still there to read.
    expect((await unread.collect()).rowCounts).toEqual([]);
    await pool.end();
  });

  it('a connection that closes before the pool takes it in is never handed out', async () => {
    let first = true;
    const pool = createPool({
      host: 'fake',
      user: 'u',
      max: 1,
      socket: () => {
        const closeAfterSetup = first;
        first = false;
        const server = new FakeServerClass((message, index) => {
          if (index === 0) return { packets: loginPackets() };
          if (index === 1)
            return { packets: serverMessage([doneBytes('le')]), close: closeAfterSetup };
          if (message.payload[0] === TokenCode.LOGOUT) {
            return { packets: serverMessage([doneBytes('le')]), close: true };
          }
          return { packets: serverMessage([doneBytes('le')]) };
        });
        return server.socket();
      },
    });
    const conn = await pool.acquire().catch((e: unknown) => e);
    if (conn instanceof Error) {
      // Heard of the close as it opened: that waiter hears it, and the slot is free.
      expect(conn).toMatchObject({ code: 'ECLOSED' });
    } else {
      // Or it closed just after being handed out: it is forgotten at once.
      await sleep(10);
      await (conn as PooledConnection).release();
    }
    expect(pool.stats.total).toBe(0);
    const next = await pool.acquire();
    expect(next.state).toBe('ready');
    await next.release();
    await pool.end();
  });

  it('a new connection that session.init left in a transaction is rolled back before it is handed out', async () => {
    const { pool, made } = fakePool({ session: { init: 'begin tran' } });
    const conn = await pool.acquire();
    expect(conn.inTransaction).toBe(false);
    expect(made[0]?.state.trancount).toBe(0);
    expect(sent(made[0]?.server as FakeServer)).toEqual(['begin tran', 'rollback tran']);
    await conn.release();
    await pool.end();
  });

  it('refuses requests it can tell are wrong before taking a connection', async () => {
    const { pool, made } = fakePool();
    await expect(pool.query(123 as never)).rejects.toBeInstanceOf(TypeError);
    await expect(pool.callProcedure('')).rejects.toBeInstanceOf(TypeError);
    await expect(pool.executeMany(1 as never, [])).rejects.toBeInstanceOf(TypeError);
    await expect(pool.executeMany('x', {} as never)).rejects.toBeInstanceOf(TypeError);
    await expect(pool.execute({} as never).collect()).rejects.toBeInstanceOf(TypeError);
    await expect(pool.transaction('x' as never)).rejects.toBeInstanceOf(TypeError);
    await expect(pool.query(sql`select 1`, [1] as never)).rejects.toThrow(
      'a Statement carries its own parameters',
    );
    await expect(pool.callProcedure('p', undefined, { recompile: 'x' as never })).rejects.toThrow(
      'options.recompile must be a boolean',
    );
    expect(made).toHaveLength(0);
    await pool.end();
  });

  it('opens no extra connection while a new one is rolled back before its first hand-out', async () => {
    const { pool, made } = fakePool({ session: { init: 'begin tran' } });
    const held = [];
    for (let i = 1; i <= 3; i++) {
      held.push(await pool.acquire());
      expect(made).toHaveLength(i);
    }
    await Promise.all(held.map((c) => c.release()));
    await pool.end();
  });

  it("checks a request's options before taking a connection for it", async () => {
    const { pool, made } = fakePool({ max: 1 });
    await expect(pool.query('select 1', [], { rowMode: 'map' as never })).rejects.toBeInstanceOf(
      RangeError,
    );
    await expect(
      pool.transaction(async () => 1, { isolationLevel: 9 as never }),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      pool.callProcedure('p', [], { types: { bigint: 'x' as never } }),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      pool.executeMany('insert t values (?)', [[1]], { errors: 'x' as never }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(made).toHaveLength(0);
    await pool.end();
  });

  it('a released handle shows the outcome of the requests it left running', async () => {
    const { pool } = fakePool();
    const conn = await pool.acquire();
    const begun = conn.query('begin tran');
    const released = conn.release();
    await begun;
    await released;
    // The begin ran before the reset rolled it back: the handle saw it.
    expect(conn.inTransaction).toBe(true);
    await pool.end();
  });

  it('a connection being closed still counts against max', async () => {
    const { pool, made } = fakePool({ max: 1, maxLifetimeMs: 20, idleTimeoutMs: 0 });
    const a = await pool.acquire();
    await sleep(30);
    const waiting = pool.acquire();
    await a.release();
    // Retired (too old): no new connection opens until its logout is over.
    expect(made).toHaveLength(1);
    const b = await waiting;
    expect(made).toHaveLength(2);
    expect(made[0]?.server.stream.destroyed || made[0]?.server.clientEnded).toBe(true);
    await b.release();
    await pool.end();
  });
});

describe('the pool runs requests', () => {
  it('query() on a connection of its own, given back once the result is in', async () => {
    const { pool, made } = fakePool({ max: 3 });
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => pool.query(`select ${i}`)),
    );
    expect(results).toHaveLength(20);
    expect(made.length).toBeLessThanOrEqual(3);
    expect(pool.stats).toMatchObject({ busy: 0, pending: 0 });
    await pool.end();
  });

  it('query() rejects as the connection does, and gives the connection back', async () => {
    const { pool } = fakePool();
    await expect(pool.query('fail')).rejects.toMatchObject({ code: 'ESERVER', number: 2601 });
    expect(pool.stats).toMatchObject({ idle: 1, busy: 0 });
    await pool.end();
  });

  it('withConnection() gives the connection back whatever fn does', async () => {
    const { pool } = fakePool();
    const thrown = new Error('fn');
    expect(
      await rejection(
        pool.withConnection(async (conn) => {
          await conn.query('select 1');
          throw thrown;
        }),
      ),
    ).toBe(thrown);
    expect(pool.stats).toMatchObject({ idle: 1, busy: 0 });
    expect(await pool.withConnection(async () => 7)).toBe(7);
    await pool.end();
  });

  it('transaction() commits on a connection of its own, and rolls back on error', async () => {
    const { pool, made } = fakePool();
    expect(
      await pool.transaction(async (tx) => (await tx.query('insert t values (1)')).rowCounts),
    ).toEqual([]);
    await rejection(
      pool.transaction(async (tx) => {
        await tx.query('insert t values (2)');
        throw new Error('no');
      }),
    );
    expect(sent(made[0]?.server as FakeServer)).toEqual([
      'begin tran',
      'insert t values (1)',
      'commit tran',
      'begin tran',
      'insert t values (2)',
      'rollback tran',
    ]);
    await pool.end();
  });

  it('execute() streams on a connection of its own, given back at the end', async () => {
    const { pool } = fakePool({ max: 1 });
    const events = [];
    for await (const event of pool.execute('select 1')) events.push(event.kind);
    expect(events).toEqual(['done']);
    expect(pool.stats).toMatchObject({ idle: 1, busy: 0 });
    const collected = await pool.execute('select 2').collect();
    expect(collected.rowCounts).toEqual([]);
    expect(pool.stats).toMatchObject({ idle: 1, busy: 0 });
    await pool.end();
  });

  it('execute() cancelled while waiting for a connection never runs', async () => {
    const { pool, made } = fakePool({ max: 1 });
    const held = await pool.acquire();
    const execution = pool.execute('select 99');
    const reading = execution.collect();
    await execution.cancel();
    expect(await rejection(reading)).toMatchObject({ code: 'ECANCEL' });
    await held.release();
    expect(sent(made[0]?.server as FakeServer)).not.toContain('select 99');
    expect(pool.stats).toMatchObject({ idle: 1, busy: 0, pending: 0 });
    await pool.end();
  });

  it('execute() left early gives the connection back once the cancel is over', async () => {
    const { pool } = fakePool({ max: 1 });
    for await (const _ of pool.execute('select 1')) break;
    expect(pool.stats).toMatchObject({ idle: 1, busy: 0 });
    // Read twice: a TypeError.
    const execution = pool.execute('select 2');
    await execution.collect();
    expect(() => execution.rows()).toThrow(TypeError);
    await pool.end();
  });

  it('execute() fails its reading with what failed to get a connection', async () => {
    const { pool } = fakePool({ max: 1, acquireTimeoutMs: 20 });
    const held = await pool.acquire();
    const iterator = pool.execute('select 1')[Symbol.asyncIterator]();
    expect(await rejection(iterator.next())).toMatchObject({ code: 'EPOOL_TIMEOUT' });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    await held.release();
    await pool.end();
  });
});

describe('end()', () => {
  it('rejects waiters, closes idle connections, and waits for those handed out', async () => {
    const { pool, made } = fakePool({ max: 1 });
    const held = await pool.acquire();
    const waiting = rejection(pool.acquire());
    let ended = false;
    const ending = pool.end().then(() => {
      ended = true;
    });
    expect(await waiting).toMatchObject({ code: 'ECLOSED' });
    await expect(pool.acquire()).rejects.toMatchObject({ code: 'ECLOSED' });
    await expect(pool.query('select 1')).rejects.toMatchObject({ code: 'ECLOSED' });
    expect(pool.end()).toBe(pool.end());
    await sleep(10);
    expect(ended).toBe(false);
    // In-flight work finishes.
    await held.query('select 1');
    await held.release();
    await ending;
    expect(pool.stats).toEqual({ total: 0, idle: 0, busy: 0, pending: 0 });
    expect(sent(made[0]?.server as FakeServer).at(-1)).toBe('LOGOUT');
  });

  it('closes a connection that opens after it', async () => {
    let open: () => void = noop;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const made: Made[] = [];
    const pool = createPool({
      host: 'fake',
      user: 'u',
      min: 1,
      socket: async () => {
        await gate;
        const one = transactional();
        made.push(one);
        return one.server.socket();
      },
    });
    const ending = pool.end();
    open();
    await ending;
    expect(pool.stats.total).toBe(0);
  });

  it('await using ends it', async () => {
    let stats: unknown;
    {
      await using pooled = fakePool().pool;
      await pooled.query('select 1');
      stats = pooled;
    }
    expect((stats as Pool).stats.total).toBe(0);
  });
});

describe("'connectionError': the pool's own failures, which no caller hears (#100)", () => {
  function heard(pool: Pool): PoolConnectionError[] {
    const events: PoolConnectionError[] = [];
    pool.on('connectionError', (event) => events.push(event));
    return events;
  }

  it('onRelease: a function that throws', async () => {
    const bug = new Error('reset bug');
    const { pool } = fakePool({
      onRelease: async () => {
        throw bug;
      },
    });
    const events = heard(pool);
    const conn = await pool.acquire();
    await conn.release();
    expect(events).toEqual([{ error: bug, phase: 'onRelease' }]);
    await pool.end();
  });

  it('reset: the pool’s own reset fails (here its `use`)', async () => {
    const refuse = (statement: string): Buffer[] | undefined =>
      statement === 'use [master]'
        ? [
            eedBytes('le', { number: 911, severity: 11, message: 'no such database' }),
            doneBytes('le', DoneStatus.ERROR),
          ]
        : undefined;
    const { pool } = fakePool({}, () => transactional(undefined, { extra: refuse }));
    const events = heard(pool);
    const conn = await pool.acquire();
    await conn.query('use [tempdb]');
    await conn.release();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ phase: 'reset', error: { number: 911 } });
    expect(pool.stats.total).toBe(0);
    await pool.end();
  });

  it('validate: a ping that fails', async () => {
    let pings = 0;
    const { pool } = fakePool({ validate: 'onAcquire' }, () =>
      transactional(undefined, {
        login: { ping: (option) => (++pings === 1 ? [[]] : [optionInfo(option)]) },
      }),
    );
    const events = heard(pool);
    await (await pool.acquire()).release();
    const next = await pool.acquire();
    expect(events).toHaveLength(1);
    expect(events[0]?.phase).toBe('validate');
    expect(events[0]?.error).toBeInstanceOf(AseError);
    await next.release();
    await pool.end();
  });

  it('connect: a connection for min that fails to open', async () => {
    const pool = createPool({
      host: 'fake',
      user: 'u',
      min: 1,
      socket: async () => {
        throw new AseError('ECONNECT', 'refused');
      },
    });
    const events = heard(pool);
    while (events.length === 0) await sleep(1);
    expect(events[0]).toMatchObject({ phase: 'connect', error: { code: 'ECONNECT' } });
    await pool.end();
  });

  it('connect: not when a waiting caller hears of it', async () => {
    const pool = createPool({
      host: 'fake',
      user: 'u',
      socket: async () => {
        throw new AseError('ECONNECT', 'refused');
      },
    });
    const events = heard(pool);
    expect(await rejection(pool.acquire())).toMatchObject({ code: 'ECONNECT' });
    expect(events).toEqual([]);
    await pool.end();
  });

  it('idle: an idle connection the server drops; not one the pool closes itself', async () => {
    const { pool, made } = fakePool({ idleTimeoutMs: 20 });
    const events = heard(pool);
    await (await pool.acquire()).release();
    made[0]?.server.send([], true);
    while (events.length === 0) await sleep(1);
    expect(events[0]).toMatchObject({ phase: 'idle', error: { code: 'ECLOSED' } });
    await (await pool.acquire()).release();
    await sleep(60); // closed for idleTimeoutMs: no event
    expect(events).toHaveLength(1);
    await pool.end();
  });
});

function noop(): void {}

describe('execute(), failing as it is handed its connection', () => {
  it('ends the reading with the error once the connection is back', async () => {
    const { pool } = fakePool({ max: 1 });
    const held = await pool.acquire();
    // Two values for one placeholder: EPARAM, once there is a connection to bind on.
    const iterator = pool.execute('select ? as a', [1, 2])[Symbol.asyncIterator]();
    const step = iterator.next();
    await held.release();
    expect(await rejection(step)).toMatchObject({ code: 'EPARAM' });
    expect(pool.stats).toMatchObject({ idle: 1, busy: 0 });
    await pool.end();
  });
});

/** Reads an iterator to its end. */
async function drain(iterator: AsyncIterator<unknown>): Promise<void> {
  while (!(await iterator.next()).done);
}
