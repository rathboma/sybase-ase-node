// The transaction helpers (M8.1) over a scripted server that keeps the
// transaction state as ASE does (test/helpers/fake-transactions.ts):
// beginTransaction(), commit(), rollback(), savepoint(), and
// transaction(fn) with its nesting, isolation level and ETRANSACTION cases.

import { describe, expect, it } from 'vitest';
import type { Connection } from '../../src/connection.ts';
import { AseError, ServerError } from '../../src/errors.ts';
import { DoneStatus } from '../../src/protocol/tokens/done.ts';
import { IsolationLevel } from '../../src/session/transaction.ts';
import { open, openWith, rejection, sent } from '../helpers/connections.ts';
import type { FakeServer } from '../helpers/fake-server.ts';
import { transactional } from '../helpers/fake-transactions.ts';
import { doneBytes, eedBytes } from '../helpers/tokens.ts';

async function setup(): Promise<{
  conn: Connection;
  state: ReturnType<typeof transactional>['state'];
  server: ReturnType<typeof transactional>['server'];
}> {
  const { server, state } = transactional();
  const conn = await open(server);
  return { conn, state, server };
}

describe('beginTransaction(), commit(), rollback()', () => {
  it('send begin tran, commit tran and rollback tran, inTransaction following the DONEs', async () => {
    const { conn, state, server } = await setup();
    await conn.beginTransaction();
    expect(conn.inTransaction).toBe(true);
    await conn.commit();
    expect(conn.inTransaction).toBe(false);
    await conn.beginTransaction();
    await conn.rollback();
    expect(conn.inTransaction).toBe(false);
    expect(state.trancount).toBe(0);
    expect(sent(server)).toEqual(['begin tran', 'commit tran', 'begin tran', 'rollback tran']);
    await conn.close();
  });

  it('nest as ASE does: commit ends the innermost, rollback all of it', async () => {
    const { conn, state } = await setup();
    await conn.beginTransaction();
    await conn.beginTransaction();
    expect(state.trancount).toBe(2);
    await conn.commit();
    expect(conn.inTransaction).toBe(true);
    await conn.rollback();
    expect(state.trancount).toBe(0);
    expect(conn.inTransaction).toBe(false);
    await conn.close();
  });

  it('a transaction at its own isolation level puts the session level back when it ends', async () => {
    const { conn, state, server } = await setup();
    await conn.beginTransaction({ isolationLevel: IsolationLevel.SERIALIZABLE });
    expect(state.isolation).toBe(3);
    await conn.commit();
    expect(state.isolation).toBe(1);
    await conn.beginTransaction({ isolationLevel: 0 });
    await conn.rollback();
    expect(state.isolation).toBe(1);
    // The session's own level needs no putting back.
    await conn.beginTransaction({ isolationLevel: 1 });
    await conn.commit();
    expect(sent(server)).toEqual([
      'set transaction isolation level 3\nbegin tran',
      'commit tran\nif @@trancount = 0 set transaction isolation level 1',
      'set transaction isolation level 0\nbegin tran',
      'rollback tran\nset transaction isolation level 1',
      'set transaction isolation level 1\nbegin tran',
      'commit tran',
    ]);
    await conn.close();
  });

  it('a rollback to a savepoint keeps the transaction and its isolation level', async () => {
    const { conn, state, server } = await setup();
    await conn.beginTransaction({ isolationLevel: 2 });
    await conn.savepoint('before update');
    await conn.rollback({ savepoint: 'before update' });
    expect(conn.inTransaction).toBe(true);
    expect(state.isolation).toBe(2);
    await conn.commit();
    expect(state.isolation).toBe(1);
    expect(sent(server).slice(1, 3)).toEqual([
      'save tran [before update]',
      'rollback tran [before update]',
    ]);
    await conn.close();
  });

  it('report the server refusing a savepoint as a ServerError', async () => {
    const { conn } = await setup();
    expect((await rejection(conn.savepoint('x'))) as ServerError).toMatchObject({ number: 628 });
    await conn.beginTransaction();
    const error = (await rejection(conn.rollback({ savepoint: 'nosuch' }))) as ServerError;
    expect(error.number).toBe(6401);
    expect(conn.inTransaction).toBe(true);
    await conn.close();
  });

  it('refuse bad arguments before anything is sent', async () => {
    const { conn, server } = await setup();
    expect(await rejection(conn.beginTransaction({ isolationLevel: 5 as never }))).toBeInstanceOf(
      RangeError,
    );
    expect(await rejection(conn.savepoint(''))).toBeInstanceOf(TypeError);
    expect(await rejection(conn.rollback({ savepoint: 3 as never }))).toBeInstanceOf(TypeError);
    expect(await rejection(conn.transaction('x' as never))).toBeInstanceOf(TypeError);
    expect(sent(server)).toEqual([]);
    await conn.close();
  });

  it('take a signal and a timeout like any request', async () => {
    const { conn } = await setup();
    const error = await rejection(conn.commit({ signal: AbortSignal.abort() }));
    expect(error).toMatchObject({ code: 'ECANCEL' });
    await conn.close();
  });
});

describe('transaction(fn)', () => {
  it('commits what fn did, and resolves with what fn resolved with', async () => {
    const { conn, server } = await setup();
    const value = await conn.transaction(async (tx) => {
      expect(tx).not.toBe(conn);
      expect(tx.inTransaction).toBe(true);
      expect(tx.spid).toBe(conn.spid);
      await tx.query('insert t values (1)');
      return 42;
    });
    expect(value).toBe(42);
    expect(conn.inTransaction).toBe(false);
    expect(sent(server)).toEqual(['begin tran', 'insert t values (1)', 'commit tran']);
    await conn.close();
  });

  it('rolls back when fn throws, and rethrows what it threw', async () => {
    const { conn, server, state } = await setup();
    const thrown = new Error('nope');
    const error = await rejection(
      conn.transaction(async (tx) => {
        await tx.query('insert t values (1)');
        throw thrown;
      }),
    );
    expect(error).toBe(thrown);
    expect(state.trancount).toBe(0);
    expect(sent(server)).toEqual(['begin tran', 'insert t values (1)', 'rollback tran']);
    await conn.close();
  });

  it('rolls back after a statement-aborting error fn lets through', async () => {
    const { conn, state } = await setup();
    const error = await rejection(conn.transaction((tx) => tx.query('fail')));
    expect(error).toBeInstanceOf(ServerError);
    expect((error as ServerError).number).toBe(2601);
    expect(state.trancount).toBe(0);
    await conn.close();
  });

  it('commits after a statement-aborting error fn catches: the transaction went on', async () => {
    const { conn, server } = await setup();
    await conn.transaction(async (tx) => {
      await tx.query('fail').catch(() => undefined);
      expect(tx.inTransaction).toBe(true);
    });
    expect(sent(server).at(-1)).toBe('commit tran');
    await conn.close();
  });

  it('refuses requests once the server rolled the transaction back, unsent', async () => {
    const { conn, server } = await setup();
    let refused: unknown;
    const error = await rejection(
      conn.transaction(async (tx) => {
        await tx.query('deadlock').catch(() => undefined);
        refused = await tx.query('insert t values (2)').catch((e: unknown) => e);
        return 'done';
      }),
    );
    expect(refused).toMatchObject({ code: 'ETRANSACTION' });
    expect((refused as Error).message).toContain('no longer open');
    expect(error).toBeInstanceOf(AseError);
    expect(error).toMatchObject({ code: 'ETRANSACTION' });
    expect(error.message).toContain('transaction() committed nothing');
    // The insert never went; the commit is sent all the same, harmless with nothing open.
    expect(sent(server)).toEqual(['begin tran', 'deadlock', 'commit tran']);
    await conn.close();
  });

  it('refuses requests through its connection once it is over', async () => {
    const { conn, server } = await setup();
    let kept: Connection | undefined;
    await conn.transaction(async (tx) => {
      kept = tx;
    });
    expect(kept?.state).toBe('closed');
    await expect(kept?.query('select 1')).rejects.toMatchObject({ code: 'ETRANSACTION' });
    expect(sent(server)).toEqual(['begin tran', 'commit tran']);
    await conn.close();
  });

  it('runs requests fn left queued before the commit, inside the transaction', async () => {
    const { conn, server } = await setup();
    let late: Promise<unknown> = Promise.resolve();
    await conn.transaction(async (tx) => {
      await tx.query('select 1');
      late = tx.query('insert t values (10)');
    });
    await late;
    expect(sent(server)).toEqual(['begin tran', 'select 1', 'insert t values (10)', 'commit tran']);
    await conn.close();
  });

  it('fails with ETRANSACTION, rolling everything back, when fn left a transaction of its own open', async () => {
    const { conn, state, server } = await setup();
    const error = await rejection(
      conn.transaction(async (tx) => {
        await tx.query('begin tran');
      }),
    );
    expect(error).toMatchObject({ code: 'ETRANSACTION' });
    expect(error.message).toContain('everything has been rolled back');
    expect(state.trancount).toBe(0);
    expect(sent(server).slice(-2)).toEqual(['commit tran', 'rollback tran']);
    await conn.close();
  });

  it('runs at its own isolation level, and puts the session level back whichever way it ends', async () => {
    const { conn, state } = await setup();
    await conn.transaction(
      async () => {
        expect(state.isolation).toBe(3);
      },
      { isolationLevel: 3 },
    );
    expect(state.isolation).toBe(1);
    await rejection(
      conn.transaction(
        () => {
          throw new Error('x');
        },
        { isolationLevel: 0 },
      ),
    );
    expect(state.isolation).toBe(1);
    // Rolled back by the server: the commit request puts it back too.
    await rejection(
      conn.transaction(
        async (tx) => {
          await tx.query('deadlock').catch(() => undefined);
        },
        { isolationLevel: 2 },
      ),
    );
    expect(state.isolation).toBe(1);
    await conn.close();
  });

  it('nests with a savepoint when a transaction is open', async () => {
    const { conn, server, state } = await setup();
    await conn.transaction(async (outer) => {
      await outer.query('insert t values (1)');
      await rejection(
        outer.transaction(async (inner) => {
          await inner.query('insert t values (2)');
          throw new Error('inner');
        }),
      );
      expect(outer.inTransaction).toBe(true);
      await outer.transaction((inner) => inner.query('insert t values (3)'));
      expect(state.trancount).toBe(1);
    });
    expect(sent(server)).toEqual([
      'begin tran',
      'insert t values (1)',
      'save tran sybase_ase_node_sp_1',
      'insert t values (2)',
      'rollback tran sybase_ase_node_sp_1',
      'save tran sybase_ase_node_sp_2',
      'insert t values (3)',
      'commit tran',
    ]);
    await conn.close();
  });

  it('refuses to begin when a transaction is already open, as its turn comes', async () => {
    const { conn, server, state } = await setup();
    await conn.beginTransaction();
    const error = await rejection(conn.transaction(async () => 1));
    expect(error).toMatchObject({ code: 'ETRANSACTION' });
    expect(error.message).toContain('already open');
    await conn.rollback();
    // Decided when its turn comes, not at the call.
    const begun = conn.query('begin tran');
    const late = rejection(conn.transaction(async () => 1));
    await begun;
    expect(await late).toMatchObject({ code: 'ETRANSACTION' });
    expect(state.trancount).toBe(1);
    expect(sent(server)).toEqual(['begin tran', 'rollback tran', 'begin tran']);
    await conn.close();
  });

  it('refuses a second transaction() while one runs on the connection', async () => {
    const { conn, server } = await setup();
    const first = conn.transaction(async (tx) => {
      await tx.query('insert t values (1)');
    });
    const error = await rejection(conn.transaction(async () => 2));
    expect(error).toMatchObject({ code: 'ETRANSACTION' });
    expect(error.message).toContain('another transaction() is running');
    await first;
    // Once it is over, the next one runs.
    expect(await conn.transaction(async () => 3)).toBe(3);
    expect(sent(server)).toEqual([
      'begin tran',
      'insert t values (1)',
      'commit tran',
      'begin tran',
      'commit tran',
    ]);
    await conn.close();
  });

  it('refuses an isolation level for a nested transaction, and a second nested one at once', async () => {
    const { conn, server } = await setup();
    await conn.transaction(async (tx) => {
      const error = await rejection(tx.transaction(async () => 1, { isolationLevel: 3 }));
      expect(error).toMatchObject({ code: 'ETRANSACTION' });
      const one = tx.transaction(async (inner) => {
        await inner.query('insert t values (1)');
      });
      const two = await rejection(tx.transaction(async () => 2));
      expect(two.message).toContain('another nested transaction() is running');
      await one;
    });
    expect(sent(server)).toEqual([
      'begin tran',
      'save tran sybase_ase_node_sp_1',
      'insert t values (1)',
      'commit tran',
    ]);
    await conn.close();
  });

  it('keeps the outer isolation level through a begin/commit pair inside it', async () => {
    const { conn, state } = await setup();
    await conn.transaction(
      async () => {
        // On the connection itself: the transaction's refuses them.
        await conn.beginTransaction();
        await conn.commit();
        expect(state.isolation).toBe(3);
      },
      { isolationLevel: 3 },
    );
    expect(state.isolation).toBe(1);
    await conn.close();
  });

  it('a nested transaction whose outer one was rolled back fails with ETRANSACTION', async () => {
    const { conn } = await setup();
    const error = await rejection(
      conn.transaction(async (outer) => {
        await outer.transaction(async (inner) => {
          await inner.query('deadlock').catch(() => undefined);
        });
      }),
    );
    expect(error).toMatchObject({ code: 'ETRANSACTION' });
    expect(error.message).toContain('nested in ended');
    await conn.close();
  });

  it('a nested rollback to a savepoint that is gone rolls everything back', async () => {
    const { conn, state, server } = await setup();
    const thrown = new Error('inner');
    const error = await rejection(
      conn.transaction(async (outer) => {
        await outer.transaction(async (inner) => {
          // The outer transaction is rolled back, and another begun: the savepoint is gone.
          // (Through the connection itself: the transaction's refuses requests once it is gone.)
          await inner.query('rollback tran');
          await conn.query('begin tran');
          throw thrown;
        });
      }),
    );
    expect(error).toBe(thrown);
    expect(state.trancount).toBe(0);
    expect(sent(server)).toContain('rollback tran sybase_ase_node_sp_1');
    await conn.close();
  });

  it("refuses to end the transaction through fn's connection: transaction() ends it", async () => {
    const { conn, server } = await setup();
    await conn.transaction(async (tx) => {
      await expect(tx.commit()).rejects.toMatchObject({ code: 'ETRANSACTION' });
      await expect(tx.rollback()).rejects.toMatchObject({ code: 'ETRANSACTION' });
      await expect(tx.beginTransaction()).rejects.toMatchObject({ code: 'ETRANSACTION' });
      // A savepoint is fine.
      await tx.savepoint('a');
      await tx.rollback({ savepoint: 'a' });
    });
    expect(sent(server)).toEqual([
      'begin tran',
      'save tran [a]',
      'rollback tran [a]',
      'commit tran',
    ]);
    await conn.close();
  });

  it('refuses requests through the outer connection while a nested transaction() runs', async () => {
    const { conn, server } = await setup();
    await conn.transaction(async (tx) => {
      const [inner, outer] = await Promise.allSettled([
        tx.transaction(async (nested) => {
          await nested.query('insert t values (2)');
          throw new Error('inner');
        }),
        tx.query('insert t values (1)'),
      ]);
      expect(inner.status).toBe('rejected');
      expect(outer).toMatchObject({ status: 'rejected', reason: { code: 'ETRANSACTION' } });
      await tx.query('insert t values (3)');
    });
    expect(sent(server)).toEqual([
      'begin tran',
      'save tran sybase_ase_node_sp_1',
      'insert t values (2)',
      'rollback tran sybase_ase_node_sp_1',
      'insert t values (3)',
      'commit tran',
    ]);
    await conn.close();
  });

  it('rolls back, and rejects, when fn returns while a nested transaction() still runs', async () => {
    const { conn, server, state } = await setup();
    let inner: Promise<unknown> = Promise.resolve();
    const error = await rejection(
      conn.transaction(async (tx) => {
        inner = tx
          .transaction(async (nested) => {
            await nested.query('insert t values (1)');
            await new Promise((resolve) => setTimeout(resolve, 20));
            await nested.query('insert t values (2)');
          })
          .catch((e: unknown) => e);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }),
    );
    expect(error).toMatchObject({ code: 'ETRANSACTION' });
    expect(error.message).toContain('nested in it was still running');
    expect(await inner).toMatchObject({ code: 'ETRANSACTION' });
    expect(state.trancount).toBe(0);
    expect(sent(server)).not.toContain('commit tran');
    expect(sent(server)).not.toContain('insert t values (2)');
    await conn.close();
  });

  it('says the outcome is unknown when the connection is lost under the commit', async () => {
    let server: FakeServer | undefined;
    const made = transactional(undefined, {
      silent: (sql) => {
        if (sql !== 'commit tran') return false;
        setTimeout(() => server?.send([], true), 5);
        return true;
      },
    });
    server = made.server;
    const conn = await open(made.server);
    const error = await rejection(conn.transaction((tx) => tx.query('insert t values (1)')));
    expect(error).toMatchObject({ code: 'ETRANSACTION' });
    expect(error.message).toContain('whether it committed is unknown');
    expect((error as AseError).cause).toMatchObject({ code: 'ECLOSED' });
  });

  it('says the outcome is unknown when the commit times out and the cancel ends the transaction', async () => {
    const made = transactional(undefined, { silent: (sql) => sql === 'commit tran' });
    const conn = await openWith(made.server, { requestTimeoutMs: 30 });
    const error = await rejection(conn.transaction((tx) => tx.query('insert t values (1)')));
    expect(error).toMatchObject({ code: 'ETRANSACTION' });
    expect((error as AseError).cause).toMatchObject({ code: 'ETIMEOUT' });
    // A timeout on the begin is a plain timeout, the transaction not left open.
    const slow = transactional(undefined, { silent: (sql) => sql === 'begin tran' });
    const other = await openWith(slow.server, { requestTimeoutMs: 30 });
    expect(await rejection(other.transaction(async () => 1))).toMatchObject({ code: 'ETIMEOUT' });
    expect(other.inTransaction).toBe(false);
    await conn.close();
    await other.close();
  });

  it('closes the connection when the rollback fails, and rethrows what fn threw', async () => {
    const { server } = transactional(undefined, {
      extra: (statement) =>
        statement === 'rollback tran'
          ? [
              eedBytes('le', { number: 3999, severity: 16, message: 'no rollback today' }),
              doneBytes('le', DoneStatus.ERROR | DoneStatus.INXACT, 0, { tranState: 1 }),
            ]
          : undefined,
    });
    const conn = await open(server);
    const closed = new Promise<unknown>((resolve) => conn.once('close', resolve));
    const thrown = new Error('fn');
    const error = await rejection(
      conn.transaction(() => {
        throw thrown;
      }),
    );
    expect(error).toBe(thrown);
    const reason = (await closed) as AseError;
    expect(reason).toMatchObject({ code: 'ETRANSACTION' });
    expect(reason.cause).toBeInstanceOf(ServerError);
    expect(conn.state).toBe('closed');
  });

  it('a commit that fails is rolled back, and rejects with its error', async () => {
    const { server, state } = transactional(undefined, {
      extra: (statement) =>
        statement === 'commit tran'
          ? [
              // The log is full: an error, the transaction still open.
              eedBytes('le', { number: 1105, severity: 17, message: 'Can not allocate space' }),
              doneBytes('le', DoneStatus.ERROR | DoneStatus.INXACT, 0, { tranState: 1 }),
            ]
          : undefined,
    });
    const conn = await open(server);
    const error = await rejection(conn.transaction((tx) => tx.query('insert t values (1)')));
    expect(error).toMatchObject({ number: 1105 });
    expect(state.trancount).toBe(0);
    expect(sent(server).slice(-2)).toEqual(['commit tran', 'rollback tran']);
    await conn.close();
  });

  it('a closed connection fails fn and the rollback alike, with what fn threw', async () => {
    const { conn, server } = await setup();
    const error = await rejection(
      conn.transaction(async (tx) => {
        server.send([], true);
        await new Promise((resolve) => conn.once('close', resolve));
        await tx.query('insert t values (1)');
      }),
    );
    expect(error).toMatchObject({ code: 'ECLOSED' });
  });
});
