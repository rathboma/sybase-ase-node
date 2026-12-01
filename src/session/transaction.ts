// Transactions (M8.1, docs/protocol/03 §11.4, D45): the SQL behind
// `beginTransaction()`, `commit()`, `rollback()`, `savepoint()` and
// `transaction(fn)`. ASE's own statements, sent as language requests:
// `begin tran`, `commit tran`, `rollback tran [savepoint]`, `save tran`,
// and `set transaction isolation level` for a transaction's own level,
// which ASE keeps for the session after the transaction (LIVE), so the
// helpers put the session's level back when it ends. `transaction(fn)`
// gives `fn` a connection scoped to the transaction: its requests are
// refused once the transaction is over, so none runs outside it unawares.

import { AseError, ServerError } from '../errors.ts';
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
   * than the session's: the session's goes back once it ends.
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

/**
 * Runs the SQL `build` makes when the request's turn comes; resolves once
 * its response is in. When the transaction ended with it, the session's
 * isolation level is known to be back (the SQL put it back).
 */
async function run(
  session: Session,
  build: () => string,
  options: WaitOptions = {},
): Promise<void> {
  await session.executeAtTurn<never>(build, options).collect();
  if (!session.inTransaction) stateOf(session).restoreIsolation = false;
}

/** `begin tran`, at `isolationLevel` when given. */
function beginSql(session: Session, isolationLevel: IsolationLevel | undefined): string {
  if (isolationLevel === undefined) return 'begin tran';
  const state = stateOf(session);
  if (isolationLevel !== session.config.isolationLevel) state.restoreIsolation = true;
  return `set transaction isolation level ${isolationLevel}\nbegin tran`;
}

/**
 * `commit tran`, then the session's isolation level back if a transaction
 * changed it, once no transaction is left open: an inner commit of nested
 * ones leaves the outer's level alone. `if @@trancount = 0` begins no
 * transaction, in chained mode on 15.7 either (LIVE).
 */
function commitSql(session: Session): string {
  if (!stateOf(session).restoreIsolation) return 'commit tran';
  const level = session.config.isolationLevel;
  return `commit tran\nif @@trancount = 0 set transaction isolation level ${level}`;
}

/** `rollback tran`, then the session's isolation level back if a transaction changed it. */
function rollbackSql(session: Session): string {
  if (!stateOf(session).restoreIsolation) return 'rollback tran';
  return `rollback tran\nset transaction isolation level ${session.config.isolationLevel}`;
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

/**
 * `commit tran`; then the session's isolation level, if a transaction
 * begun here changed it and no transaction is left open.
 */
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
 * One `transaction()` call, as the connection it gives `fn` sees it:
 * requests can be made through it while it is {@link active}, and run if
 * the server still has a transaction open as their turn comes; a nested
 * `transaction()` on that connection runs inside it, one at a time.
 */
export class TransactionScope {
  /** `fn` hasn't settled yet. */
  active = true;
  /** A nested `transaction()` is running in it. */
  running = false;
  readonly parent: TransactionScope | undefined;

  constructor(parent: TransactionScope | undefined) {
    this.parent = parent;
  }

  /**
   * For a request made through this scope's connection (not its own
   * statements): throws `ETRANSACTION` once it may no longer be made, and
   * while a nested `transaction()` runs, whose savepoint would take the
   * request with it if it rolled back.
   */
  checkRequest(): void {
    this.checkActive();
    if (this.running) {
      throw new AseError(
        'ETRANSACTION',
        'a transaction() nested in this one is running: make requests through the connection it ' +
          'gives its function, or once it is over',
      );
    }
  }

  /** Throws `ETRANSACTION` once a request of this transaction may no longer run. */
  checkActive(): void {
    for (
      let scope: TransactionScope | undefined = this;
      scope !== undefined;
      scope = scope.parent
    ) {
      if (!scope.active) {
        throw new AseError(
          'ETRANSACTION',
          'the transaction this connection was given for is over: use the connection itself',
        );
      }
    }
  }

  /**
   * At a request's turn: throws `ETRANSACTION` once the server no longer
   * has the transaction open (it rolled it back, or it was ended), so
   * that nothing meant for the transaction runs outside it, committed by
   * itself. A request made while `fn` ran, whose turn comes after, still
   * comes before the commit or rollback queued behind it: it runs.
   */
  checkTurn(session: Session): void {
    if (!session.inTransaction) {
      throw new AseError(
        'ETRANSACTION',
        'the transaction is no longer open (the server rolled it back: a deadlock, an error that ' +
          'aborts the batch, a cancel during DML; or it was ended), so this request was not sent',
      );
    }
  }
}

/** How `runTransaction` reaches the connection it runs on. */
export interface TransactionHost<C> {
  /** The session, for a request; throws once the connection can't be used (a released pooled one). */
  live(): Session;
  /** The scope of the `transaction()` this one is nested in, if any. */
  readonly scope: TransactionScope | undefined;
  /**
   * Set while a top-level `transaction()` runs on this connection (a
   * scope's own `running` stands for it when nested). Per connection, not
   * per session: a pool's next holder isn't kept waiting by a released
   * one's transaction, whose requests are refused anyway.
   */
  readonly lock: { running: boolean };
  /** The connection to give `fn`: scoped to `scope`. */
  open(scope: TransactionScope): C;
}

/**
 * Runs `fn` in a transaction (`conn.transaction(fn)`): begins one, runs
 * `fn` with a connection scoped to it, and commits once `fn` resolves, or
 * rolls back if it throws, rethrowing what it threw. On a scoped
 * connection (`host.scope`) it is nested: a savepoint (`save tran`),
 * rolled back to if `fn` throws, and left for the outer one to commit.
 *
 * Requests made through the connection `fn` gets are refused
 * (`ETRANSACTION`, unsent) once the server no longer has the transaction
 * open, once `fn` has settled, and while a `transaction()` nested in it
 * runs; so are its `commit()`, `beginTransaction()` and whole
 * `rollback()`, as `transaction()` ends the transaction. A top-level one fails with
 * `ETRANSACTION` when another top-level `transaction()` is running on the
 * session, or a transaction is already open as its turn comes (begun by
 * `beginTransaction()`, SQL, or in chained mode a statement): it won't
 * commit work it didn't begin, nor nest in it.
 *
 * Fails with `ETRANSACTION` too when the transaction didn't last until
 * `fn` resolved (the server rolled it back, or SQL `fn` ran ended it:
 * this commits nothing), when `fn` returned while a nested one still ran,
 * or a transaction `fn` began itself was still open after the commit
 * (both rolled back), and when the commit was cut short (a timeout, a
 * lost connection) with the transaction gone: whether it committed is
 * unknown. If rolling back fails, the connection is closed (the server
 * rolls back what was open when a session ends), and `fn`'s error is
 * rethrown all the same. The statements take the connection's
 * `requestTimeoutMs`.
 */
export async function runTransaction<C, T>(
  host: TransactionHost<C>,
  fn: (connection: C) => Promise<T>,
  isolationLevel: IsolationLevel | undefined,
): Promise<T> {
  const parent = host.scope;
  if (parent !== undefined && isolationLevel !== undefined) {
    throw new AseError(
      'ETRANSACTION',
      "a nested transaction can't have an isolation level of its own: set it on the outer one",
    );
  }
  const session = host.live();
  parent?.checkActive();
  const owner: { running: boolean } = parent ?? host.lock;
  if (owner.running) {
    throw new AseError(
      'ETRANSACTION',
      parent === undefined
        ? 'another transaction() is running on this connection: run them one after another (or on ' +
            'connections of their own), or nest with the connection the running one gives its function'
        : 'another nested transaction() is running in this transaction: run them one after another',
    );
  }
  owner.running = true;
  try {
    return await (parent === undefined
      ? topLevel(host, session, fn, isolationLevel)
      : nested(host, parent, fn));
  } finally {
    owner.running = false;
  }
}

async function topLevel<C, T>(
  host: TransactionHost<C>,
  session: Session,
  fn: (connection: C) => Promise<T>,
  isolationLevel: IsolationLevel | undefined,
): Promise<T> {
  let began = false;
  try {
    await run(session, () => {
      if (session.inTransaction) {
        throw new AseError(
          'ETRANSACTION',
          'a transaction is already open on this connection (begun with beginTransaction() or SQL, ' +
            'or in chained mode by a statement): commit or roll it back first',
        );
      }
      began = true;
      return beginSql(session, isolationLevel);
    });
  } catch (error) {
    // Cancelled or failed after the server began it: don't leave it open.
    if (began && session.inTransaction) await undo(host, undefined);
    throw error;
  }

  const scope = new TransactionScope(undefined);
  const value = await runIn(host, scope, fn, undefined);

  let wasOpen = false;
  try {
    await run(host.live(), () => {
      wasOpen = session.inTransaction;
      return commitSql(session);
    });
  } catch (error) {
    if (!(error instanceof ServerError) && (session.state === 'closed' || !session.inTransaction)) {
      // Cut short (a timeout, a cancel, a lost connection) with the transaction gone.
      throw new AseError(
        'ETRANSACTION',
        `the commit was interrupted (${(error as Error).message}): whether it committed is unknown`,
        { cause: error },
      );
    }
    await undo(host, undefined);
    throw error;
  }
  if (!wasOpen) {
    throw new AseError(
      'ETRANSACTION',
      'the transaction was no longer open when the function returned, so transaction() committed ' +
        'nothing: the server rolled it back (a deadlock, an error that aborts the batch, a cancel during ' +
        'DML), and the requests made through its connection after that were refused; or SQL the function ' +
        'ran ended it',
    );
  }
  if (session.inTransaction) {
    await undo(host, undefined);
    throw new AseError(
      'ETRANSACTION',
      'a transaction was still open after the commit: the function began one (begin tran) it did not end, ' +
        'so the commit ended only that one; everything has been rolled back',
    );
  }
  return value;
}

async function nested<C, T>(
  host: TransactionHost<C>,
  parent: TransactionScope,
  fn: (connection: C) => Promise<T>,
): Promise<T> {
  const session = host.live();
  const state = stateOf(session);
  state.savepoints += 1;
  const savepoint = `sybase_ase_node_sp_${state.savepoints}`;
  await run(session, () => `save tran ${savepoint}`, {
    check: () => parent.checkTurn(session),
  });

  const scope = new TransactionScope(parent);
  const value = await runIn(host, scope, fn, savepoint);
  await host.live().drain();
  if (session.state !== 'closed' && !session.inTransaction) {
    throw new AseError(
      'ETRANSACTION',
      'the transaction this one was nested in ended while the function ran: the server rolled it back ' +
        '(a deadlock, an error that aborts the batch, a cancel during DML) or the function ended it',
    );
  }
  return value;
}

/**
 * Runs `fn` with the connection for `scope`, which ends when `fn`
 * settles. If `fn` throws, or returns while a `transaction()` nested in
 * it still runs (whose work would otherwise be committed half-done, or
 * not undone when it fails), what `transaction()` began is undone
 * ({@link undo}) and that rejects.
 */
async function runIn<C, T>(
  host: TransactionHost<C>,
  scope: TransactionScope,
  fn: (connection: C) => Promise<T>,
  savepoint: string | undefined,
): Promise<T> {
  let value: T;
  try {
    value = await fn(host.open(scope));
  } catch (error) {
    scope.active = false;
    await undo(host, savepoint);
    throw error;
  }
  scope.active = false;
  if (scope.running) {
    await undo(host, savepoint);
    throw new AseError(
      'ETRANSACTION',
      'the function returned while a transaction() nested in it was still running: await it; ' +
        `${savepoint === undefined ? 'everything has' : 'its work has'} been rolled back`,
    );
  }
  return value;
}

/**
 * Undoes what `transaction()` began: the whole transaction, or back to
 * `savepoint` when it was nested. Rolling back to a savepoint that is
 * gone (the transaction it was in rolled back, and another begun) rolls
 * back the whole transaction instead, so nothing of `fn`'s is ever
 * committed. When even that fails, the connection is closed: the server
 * rolls back what was open on a disconnect. Nothing is sent once the
 * connection can't be used through `host` (a pooled one released: the
 * pool's reset rolls back). Never throws.
 */
async function undo<C>(host: TransactionHost<C>, savepoint: string | undefined): Promise<void> {
  const session = owned(host);
  if (session === undefined) return;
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
    if (owned(host) === undefined) return;
    await run(session, () => rollbackSql(session));
  } catch (error) {
    if (owned(host) !== undefined && session.state !== 'closed') {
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

/** The session, while the connection can still be used through `host`. */
function owned<C>(host: TransactionHost<C>): Session | undefined {
  try {
    return host.live();
  } catch {
    return undefined;
  }
}
