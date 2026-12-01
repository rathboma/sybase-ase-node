// Transactions (M8.1, docs/protocol/03 §11.4): the SQL behind
// `beginTransaction()`, `commit()`, `rollback()`, `savepoint()` and
// `transaction(fn)`. ASE's own statements, sent as language requests:
// `begin tran`, `commit tran`, `rollback tran [savepoint]`, `save tran`,
// and `set transaction isolation level` for a transaction's own level,
// which ASE keeps for the session after the transaction (LIVE), so the
// helpers put the session's level back when it ends.

import { AseError } from '../errors.ts';
import { quoteIdentifier } from '../sql/identifier.ts';
import type { Session, WaitOptions } from './session.ts';

/**
 * ASE's isolation levels (`set transaction isolation level`): 0 read
 * uncommitted, 1 read committed (ASE's default), 2 repeatable read, 3
 * serializable.
 */
export type IsolationLevel = 0 | 1 | 2 | 3;

/** The isolation levels by name. */
export const IsolationLevel: {
  readonly READ_UNCOMMITTED: 0;
  readonly READ_COMMITTED: 1;
  readonly REPEATABLE_READ: 2;
  readonly SERIALIZABLE: 3;
} = {
  READ_UNCOMMITTED: 0,
  READ_COMMITTED: 1,
  REPEATABLE_READ: 2,
  SERIALIZABLE: 3,
};

/** `value` if it is an isolation level, 0 to 3; throws a `RangeError` otherwise. */
export function checkIsolationLevel(name: string, value: unknown): IsolationLevel {
  if (!(value === 0 || value === 1 || value === 2 || value === 3)) {
    throw new RangeError(`${name} must be an isolation level, 0 to 3, not ${String(value)}`);
  }
  return value;
}

/** A savepoint name, checked: a non-empty string. */
export function checkSavepoint(name: unknown): string {
  if (typeof name !== 'string' || name === '') {
    throw new TypeError('a savepoint name must be a non-empty string');
  }
  return name;
}

/** What the helpers remember about a session's transaction. */
interface TransactionState {
  /**
   * A transaction begun through the API set an isolation level other
   * than the session's: `commit()` and `rollback()` put the session's back.
   */
  restoreIsolation: boolean;
  /** The savepoints `transaction()` has named so far: the next one's number is one more. */
  savepoints: number;
}

const states = new WeakMap<Session, TransactionState>();

function stateOf(session: Session): TransactionState {
  let state = states.get(session);
  if (state === undefined) {
    state = { restoreIsolation: false, savepoints: 0 };
    states.set(session, state);
  }
  return state;
}

/** Runs the SQL `build` makes when the request's turn comes; resolves once its response is in. */
function run(session: Session, build: () => string, options: WaitOptions = {}): Promise<void> {
  return session
    .executeAtTurn<never>(build, options)
    .collect()
    .then(() => undefined);
}

/** `set transaction isolation level <the session's>`, when a transaction changed it. */
function restoreIsolation(session: Session, state: TransactionState): string {
  if (!state.restoreIsolation) return '';
  state.restoreIsolation = false;
  return `\nset transaction isolation level ${session.config.isolationLevel}`;
}

/** `begin tran`, at `isolationLevel` when given. */
function beginSql(session: Session, isolationLevel: IsolationLevel | undefined): string {
  if (isolationLevel === undefined) return 'begin tran';
  const state = stateOf(session);
  if (isolationLevel !== session.config.isolationLevel) state.restoreIsolation = true;
  return `set transaction isolation level ${isolationLevel}\nbegin tran`;
}

/** `commit tran`, then the session's isolation level back if the transaction changed it. */
function commitSql(session: Session): string {
  return `commit tran${restoreIsolation(session, stateOf(session))}`;
}

/** `rollback tran`, then the session's isolation level back if the transaction changed it. */
function rollbackSql(session: Session): string {
  return `rollback tran${restoreIsolation(session, stateOf(session))}`;
}

/**
 * `begin tran`, at `isolationLevel` when given (`set transaction isolation
 * level` first, in the same request). Nests in a transaction already open,
 * as ASE's `begin tran` does.
 */
export function beginTransaction(
  session: Session,
  isolationLevel: IsolationLevel | undefined,
  options?: WaitOptions,
): Promise<void> {
  return run(session, () => beginSql(session, isolationLevel), options);
}

/** `commit tran`; then the session's isolation level, if a transaction begun here changed it. */
export function commitTransaction(session: Session, options?: WaitOptions): Promise<void> {
  return run(session, () => commitSql(session), options);
}

/**
 * `rollback tran`, the whole transaction, then the session's isolation
 * level back as {@link commitTransaction} does; or with `savepoint`,
 * `rollback tran <savepoint>`, which leaves the transaction open.
 */
export function rollbackTransaction(
  session: Session,
  savepoint: string | undefined,
  options?: WaitOptions,
): Promise<void> {
  const build =
    savepoint === undefined
      ? () => rollbackSql(session)
      : () => `rollback tran ${quoteIdentifier(savepoint)}`;
  return run(session, build, options);
}

/** `save tran <name>`: a savepoint in the open transaction. */
export function saveTransaction(
  session: Session,
  name: string,
  options?: WaitOptions,
): Promise<void> {
  return run(session, () => `save tran ${quoteIdentifier(name)}`, options);
}

/**
 * Puts a session back as a pool hands it out (`onRelease: 'rollback'`),
 * once the requests made before have finished: rolls back a transaction
 * left open, puts the session's isolation level back if a transaction
 * changed it, and goes back to `database` if a `use` left it. One request
 * when anything needs doing, none otherwise. Rejects as a query does.
 */
export async function resetSession(session: Session, database: string): Promise<void> {
  await session.drain();
  const state = stateOf(session);
  const rollback = session.inTransaction || state.restoreIsolation;
  const use = database !== '' && session.database !== database;
  if (session.state === 'closed' || !(rollback || use)) return;
  await run(session, () => {
    const statements: string[] = [];
    // First: a `use` inside a transaction outlives its rollback (LIVE).
    if (rollback) statements.push(rollbackSql(session));
    if (use) statements.push(`use ${quoteIdentifier(database)}`);
    return statements.join('\n');
  });
}

/**
 * Runs `fn` in a transaction (`conn.transaction(fn)`): begins one, runs
 * `fn(connection)`, and commits once it resolves, or rolls back if it
 * throws, rethrowing what it threw. When a transaction is already open
 * as the request takes its turn (one begun before, an outer
 * `transaction()`, or in chained mode one a statement began), this one
 * is nested: a savepoint (`save tran`), rolled back to if `fn` throws,
 * and left for the open transaction's owner to commit.
 *
 * Fails with `ETRANSACTION` when the transaction didn't end as `fn` left
 * it: it was gone when `fn` resolved (the server rolled it back: a
 * deadlock, a batch-aborting error `fn` caught, a cancel during DML; or
 * `fn` ended it), so nothing was committed; or a transaction `fn` began
 * itself was still open after the commit, which then ended only that one
 * (everything is then rolled back). If rolling back fails, the
 * connection is closed (the server rolls back what was open on a
 * disconnect), and `fn`'s error is rethrown all the same.
 */
export async function runTransaction<C, T>(
  session: Session,
  connection: C,
  fn: (connection: C) => Promise<T>,
  isolationLevel: IsolationLevel | undefined,
): Promise<T> {
  let savepoint: string | undefined;
  await run(session, () => {
    if (!session.inTransaction) return beginSql(session, isolationLevel);
    if (isolationLevel !== undefined) {
      throw new AseError(
        'ETRANSACTION',
        "a transaction nested in one already open can't have an isolation level of its own: set it on the outer one",
      );
    }
    const state = stateOf(session);
    state.savepoints += 1;
    savepoint = `sybase_ase_node_sp_${state.savepoints}`;
    return `save tran ${savepoint}`;
  });

  let value: T;
  try {
    value = await fn(connection);
  } catch (error) {
    await undo(session, savepoint);
    throw error;
  }

  if (savepoint !== undefined) {
    await session.drain();
    if (session.state !== 'closed' && !session.inTransaction) {
      throw new AseError(
        'ETRANSACTION',
        'the transaction this one was nested in ended while the function ran: the server rolled it back ' +
          '(a deadlock, a batch-aborting error, a cancel during DML) or the function ended it',
      );
    }
    return value;
  }

  let wasOpen = false;
  try {
    await run(session, () => {
      wasOpen = session.inTransaction;
      return commitSql(session);
    });
  } catch (error) {
    await undo(session, undefined);
    throw error;
  }
  if (!wasOpen) {
    throw new AseError(
      'ETRANSACTION',
      'the transaction was no longer open when the function returned, so nothing was committed: the server ' +
        'rolled it back (a deadlock, a batch-aborting error, a cancel during DML) or the function ended it',
    );
  }
  if (session.inTransaction) {
    await undo(session, undefined);
    throw new AseError(
      'ETRANSACTION',
      'a transaction was still open after the commit: the function began one (begin tran) it did not end, ' +
        'so the commit ended only that one; everything has been rolled back',
    );
  }
  return value;
}

/**
 * Undoes what `transaction()` began: the whole transaction, or back to
 * `savepoint` when it was nested. Rolling back to a savepoint that is
 * gone (the transaction it was in rolled back, and in chained mode
 * another begun) rolls back the whole transaction instead, so nothing
 * of `fn`'s is ever committed. When even that fails, the connection is
 * closed: the server rolls back what was open on a disconnect. Never
 * throws.
 */
async function undo(session: Session, savepoint: string | undefined): Promise<void> {
  if (savepoint !== undefined) {
    try {
      // Nothing open: the savepoint went with its transaction; the rollback is a no-op (LIVE).
      await run(session, () =>
        session.inTransaction ? `rollback tran ${savepoint}` : rollbackSql(session),
      );
      return;
    } catch {
      // The whole transaction, below.
    }
  }
  try {
    await run(session, () => rollbackSql(session));
  } catch (error) {
    if (session.state !== 'closed') {
      session.destroy(
        new AseError(
          'ETRANSACTION',
          'the transaction could not be rolled back, so the connection was closed (the server rolls it back)',
          { cause: error },
        ),
      );
    }
  }
}
