// Transactions against the live server (M8.1, docs/protocol/03 §11.4):
// what a second connection sees of a commit and a rollback, nested `begin
// tran`, savepoints, isolation levels, transaction(fn) committing, rolling
// back and nesting, a statement-aborting error leaving the transaction
// open, a batch-aborting one ending it, and chained mode. Run against the
// iso_1 16.0 server and the utf8 15.7 one (docs/TESTING.md).

import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import type { ConnectOptions } from '../../src/config.ts';
import { type Connection, connect } from '../../src/connection.ts';
import { AseError, ServerError } from '../../src/errors.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;
const TABLE = 'm81_tx';

const open: Connection[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

async function connection(options: Partial<ConnectOptions> = {}): Promise<Connection> {
  const conn = await connect({ host, port, user, password, database, ...options });
  open.push(conn);
  return conn;
}

async function ids(conn: Connection): Promise<number[]> {
  // At read committed, which waits on a writer's locks: the tests read
  // only once the writer has committed or rolled back.
  const { rows } = await conn.query<[number]>(`select id from ${TABLE} order by id`, undefined, {
    rowMode: 'array',
  });
  return rows.map(([id]) => id);
}

async function scalar(conn: Connection, sql: string): Promise<unknown> {
  const { rows } = await conn.query<unknown[]>(sql, undefined, { rowMode: 'array' });
  return rows[0]?.[0];
}

describeIntegration('transactions', () => {
  beforeAll(async () => {
    const conn = await connect({ host, port, user, password, database });
    try {
      await conn.query(`if object_id('${TABLE}') is not null drop table ${TABLE}`);
      await conn.query(`create table ${TABLE} (id int not null primary key, v varchar(10) null)`);
    } finally {
      await conn.close();
    }
  });

  beforeEach(async () => {
    const conn = await connection();
    await conn.query(`delete ${TABLE}`);
  });

  afterAll(async () => {
    const conn = await connect({ host, port, user, password, database });
    try {
      await conn.query(`if object_id('${TABLE}') is not null drop table ${TABLE}`);
    } finally {
      await conn.close();
    }
  });

  it('a commit is visible from a second connection, a rollback is not', async () => {
    const writer = await connection();
    const reader = await connection();
    await writer.beginTransaction();
    expect(writer.inTransaction).toBe(true);
    await writer.query(`insert ${TABLE} values (1, 'a')`);
    await writer.commit();
    expect(writer.inTransaction).toBe(false);
    expect(await ids(reader)).toEqual([1]);

    await writer.beginTransaction();
    await writer.query(`insert ${TABLE} values (2, 'b')`);
    // Uncommitted, at isolation 0 a reader sees it.
    expect(
      await scalar(reader, `select count(*) from ${TABLE} at isolation read uncommitted`),
    ).toBe(2);
    await writer.rollback();
    expect(await ids(reader)).toEqual([1]);
  });

  it('nested begin tran: @@trancount 2, a commit ends one, a rollback undoes everything', async () => {
    const conn = await connection();
    await conn.beginTransaction();
    await conn.query(`insert ${TABLE} values (1, 'a')`);
    await conn.beginTransaction();
    await conn.query(`insert ${TABLE} values (2, 'b')`);
    expect(await scalar(conn, 'select @@trancount')).toBe(2);
    await conn.commit();
    expect(await scalar(conn, 'select @@trancount')).toBe(1);
    expect(conn.inTransaction).toBe(true);
    await conn.rollback();
    expect(await scalar(conn, 'select @@trancount')).toBe(0);
    expect(conn.inTransaction).toBe(false);
    expect(await ids(conn)).toEqual([]);
  });

  it('commit and rollback with no transaction open do nothing', async () => {
    const conn = await connection();
    await conn.commit();
    await conn.rollback();
    expect(conn.inTransaction).toBe(false);
  });

  it('savepoints: rolling back to one keeps the transaction and what came before', async () => {
    const conn = await connection();
    await conn.beginTransaction();
    await conn.query(`insert ${TABLE} values (1, 'a')`);
    await conn.savepoint('after one');
    await conn.query(`insert ${TABLE} values (2, 'b')`);
    await conn.rollback({ savepoint: 'after one' });
    expect(conn.inTransaction).toBe(true);
    await conn.commit();
    expect(await ids(conn)).toEqual([1]);
    // No transaction: 628. An unknown savepoint: 6401.
    expect(await serverErrorOf(conn.savepoint('x'))).toBe(628);
    await conn.beginTransaction();
    expect(await serverErrorOf(conn.rollback({ savepoint: 'nosuch' }))).toBe(6401);
    expect(conn.inTransaction).toBe(true);
    await conn.rollback();
  });

  it('a transaction at its own isolation level, then the session level again', async () => {
    const conn = await connection();
    expect(await scalar(conn, 'select @@isolation')).toBe(1);
    await conn.beginTransaction({ isolationLevel: 3 });
    expect(await scalar(conn, 'select @@isolation')).toBe(3);
    await conn.commit();
    expect(await scalar(conn, 'select @@isolation')).toBe(1);
    await conn.transaction(
      async (tx) => {
        expect(await scalar(tx, 'select @@isolation')).toBe(0);
      },
      { isolationLevel: 0 },
    );
    expect(await scalar(conn, 'select @@isolation')).toBe(1);
  });

  it('session.isolationLevel sets the session level, which transactions go back to', async () => {
    const conn = await connection({ session: { isolationLevel: 2 } });
    expect(await scalar(conn, 'select @@isolation')).toBe(2);
    await conn.transaction(async () => undefined, { isolationLevel: 3 });
    expect(await scalar(conn, 'select @@isolation')).toBe(2);
  });

  it('transaction(fn) commits, and an error inside it rolls back', async () => {
    const conn = await connection();
    const reader = await connection();
    const value = await conn.transaction(async (tx) => {
      await tx.query(`insert ${TABLE} values (1, 'a')`);
      return 'ok';
    });
    expect(value).toBe('ok');
    expect(await ids(reader)).toEqual([1]);

    const thrown = new Error('changed my mind');
    const error = await conn
      .transaction(async (tx) => {
        await tx.query(`insert ${TABLE} values (2, 'b')`);
        throw thrown;
      })
      .catch((e: unknown) => e);
    expect(error).toBe(thrown);
    expect(conn.inTransaction).toBe(false);
    expect(await ids(reader)).toEqual([1]);
  });

  it('a duplicate key inside a transaction aborts the statement only: it stays open', async () => {
    const conn = await connection();
    await conn.beginTransaction();
    await conn.query(`insert ${TABLE} values (1, 'a')`);
    const error = await conn.query(`insert ${TABLE} values (1, 'b')`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServerError);
    expect((error as ServerError).number).toBe(2601);
    expect(conn.inTransaction).toBe(true);
    expect(await scalar(conn, 'select @@trancount')).toBe(1);
    await conn.commit();
    expect(await ids(conn)).toEqual([1]);
  });

  it('a batch-aborting error rolls the transaction back, and the API says so', async () => {
    const conn = await connection();
    await conn.beginTransaction();
    await conn.query(`insert ${TABLE} values (1, 'a')`);
    const error = await conn.query("select convert(int, 'abc')").catch((e: unknown) => e);
    expect((error as ServerError).number).toBe(249);
    expect(conn.inTransaction).toBe(false);
    expect(await ids(conn)).toEqual([]);
  });

  it('transaction(fn) fails with ETRANSACTION when fn swallowed a batch-aborting error', async () => {
    const conn = await connection();
    const error = await conn
      .transaction(async (tx) => {
        await tx.query(`insert ${TABLE} values (1, 'a')`);
        await tx.query("select convert(int, 'abc')").catch(() => undefined);
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AseError);
    expect((error as AseError).code).toBe('ETRANSACTION');
    expect((error as AseError).message).toContain('transaction() committed nothing');
    expect(await ids(conn)).toEqual([]);
  });

  it('a nested transaction(fn) is a savepoint: its error undoes only its own work', async () => {
    const conn = await connection();
    await conn.transaction(async (outer) => {
      await outer.query(`insert ${TABLE} values (1, 'a')`);
      await outer
        .transaction(async (inner) => {
          await inner.query(`insert ${TABLE} values (2, 'b')`);
          throw new Error('inner');
        })
        .catch(() => undefined);
      await outer.transaction((inner) => inner.query(`insert ${TABLE} values (3, 'c')`));
      expect(await scalar(outer, 'select @@trancount')).toBe(1);
    });
    expect(await ids(conn)).toEqual([1, 3]);
  });

  it('chained mode: @@tranchained 1, implicit transactions seen by the API, commit() ends them', async () => {
    const conn = await connection({ session: { chained: true } });
    const reader = await connection();
    expect(await scalar(conn, 'select @@tranchained')).toBe(1);
    await conn.query(`insert ${TABLE} values (1, 'a')`);
    expect(conn.inTransaction).toBe(true);
    await conn.rollback();
    expect(conn.inTransaction).toBe(false);
    await conn.query(`insert ${TABLE} values (2, 'b')`);
    expect(conn.inTransaction).toBe(true);
    await conn.commit();
    expect(conn.inTransaction).toBe(false);
    expect(await ids(reader)).toEqual([2]);
  });

  it('chained mode: transaction(fn) commits when none is open, and refuses when one is', async () => {
    const conn = await connection({ session: { chained: true } });
    const reader = await connection();
    await conn.rollback();
    await conn.transaction((tx) => tx.query(`insert ${TABLE} values (1, 'a')`));
    expect(conn.inTransaction).toBe(false);
    expect(await ids(reader)).toEqual([1]);
    // A statement began a transaction: transaction() won't commit work it didn't begin.
    await conn.query(`insert ${TABLE} values (2, 'b')`);
    const error = await conn
      .transaction((tx) => tx.query(`insert ${TABLE} values (3, 'c')`))
      .catch((e: unknown) => e);
    expect((error as AseError).code).toBe('ETRANSACTION');
    expect(conn.inTransaction).toBe(true);
    await conn.rollback();
    expect(await ids(reader)).toEqual([1]);
  });

  it('requests through the transaction are refused once the server rolled it back', async () => {
    const conn = await connection();
    let refused: unknown;
    const error = await conn
      .transaction(async (tx) => {
        await tx.query(`insert ${TABLE} values (1, 'a')`);
        await tx.query("select convert(int, 'abc')").catch(() => undefined);
        refused = await tx.query(`insert ${TABLE} values (2, 'b')`).catch((e: unknown) => e);
      })
      .catch((e: unknown) => e);
    expect((refused as AseError).code).toBe('ETRANSACTION');
    expect((error as AseError).code).toBe('ETRANSACTION');
    expect(await ids(conn)).toEqual([]);
  });

  it('a begin/commit pair inside a transaction keeps its isolation level', async () => {
    const conn = await connection();
    await conn.transaction(
      async (tx) => {
        // On the connection itself: the transaction's refuses them (transaction() ends it).
        await expect(tx.commit()).rejects.toMatchObject({ code: 'ETRANSACTION' });
        await conn.beginTransaction();
        await conn.commit();
        expect(await scalar(tx, 'select @@isolation')).toBe(3);
      },
      { isolationLevel: 3 },
    );
    expect(await scalar(conn, 'select @@isolation')).toBe(1);
  });
});

async function serverErrorOf(promise: Promise<unknown>): Promise<number | undefined> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ServerError);
  return (error as ServerError).number;
}
