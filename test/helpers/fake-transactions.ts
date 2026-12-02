// A scripted server that keeps a session's transaction state the way ASE
// does (docs/protocol/03 §11.4, LIVE): `begin tran` nests, `commit tran`
// ends the innermost, `rollback tran` all of it (both do nothing with no
// transaction open), `save tran` needs one, `rollback tran <savepoint>`
// needs that savepoint; the isolation level and database are kept, the
// DONEs carry INXACT while a transaction is open. For the tests of the
// transaction helpers and the pool's reset, with no ASE.

import { DoneStatus, TranState } from '../../src/protocol/tokens/done.ts';
import { EnvChangeType } from '../../src/protocol/tokens/envchange.ts';
import { type ScriptedLogin, scripted } from './connections.ts';
import type { FakeServer } from './fake-server.ts';
import { doneBytes, eedBytes, envChangeBytes } from './tokens.ts';

export interface TransactionalState {
  trancount: number;
  savepoints: string[];
  isolation: number;
  database: string;
  /** Every statement run, in order: the setup batch's included. */
  readonly log: string[];
}

/**
 * Statements the tests use to stand for what a server does:
 * `fail` aborts the statement (a duplicate key: the transaction goes on),
 * `deadlock` rolls the transaction back and aborts the batch (1205),
 * `hang` answers nothing.
 */
export function transactional(
  state: TransactionalState = newState(),
  options: {
    readonly extra?: (statement: string) => Buffer[] | undefined;
    /** A batch to leave unanswered, as a `waitfor` (or a dead link) would. */
    readonly silent?: (sql: string) => boolean;
    /** How the server answers the rest: attentions, probes, pings. */
    readonly login?: ScriptedLogin;
  } = {},
): { server: FakeServer; state: TransactionalState } {
  const server = scripted((sql) => {
    if (sql === 'hang' || options.silent?.(sql) === true) return null;
    return runBatch(state, sql, options.extra);
  }, options.login);
  return { server, state };
}

export function newState(): TransactionalState {
  return { trancount: 0, savepoints: [], isolation: 1, database: 'master', log: [] };
}

function unquote(name: string): string {
  return name.startsWith('[') ? name.slice(1, -1).replaceAll(']]', ']') : name;
}

function runBatch(
  state: TransactionalState,
  sql: string,
  extra: ((statement: string) => Buffer[] | undefined) | undefined,
): Buffer[] {
  const tokens: Buffer[] = [];
  const statements = sql.split('\n').filter((line) => line.trim() !== '');
  if (statements.length === 0) statements.push('');
  for (const [i, line] of statements.entries()) {
    state.log.push(line);
    // `if @@trancount = 0 <statement>`, as the helpers send it.
    const guarded = /^if @@trancount = 0 (.+)$/.exec(line);
    const statement = guarded === null ? line : state.trancount === 0 ? (guarded[1] as string) : '';
    const last = i === statements.length - 1;
    const more = last ? 0 : DoneStatus.MORE;
    const done = (status = 0, tranState?: number): Buffer =>
      doneBytes('le', status | more | (state.trancount > 0 ? DoneStatus.INXACT : 0), 0, {
        tranState: tranState ?? (state.trancount > 0 ? TranState.IN_PROGRESS : TranState.COMPLETED),
      });
    const error = (number: number, message: string, severity = 16): Buffer =>
      eedBytes('le', { number, severity, message });
    const rollbackTo = /^rollback tran (.+)$/.exec(statement);
    const save = /^save tran (.+)$/.exec(statement);
    const isolation = /^set transaction isolation level (\d)$/.exec(statement);
    const use = /^use (.+)$/.exec(statement);
    const own = extra?.(statement);
    if (own !== undefined) {
      tokens.push(...own);
    } else if (statement === 'begin tran') {
      state.trancount += 1;
      tokens.push(done());
    } else if (statement === 'commit tran') {
      state.trancount = Math.max(0, state.trancount - 1);
      if (state.trancount === 0) state.savepoints = [];
      tokens.push(done());
    } else if (statement === 'rollback tran') {
      const was = state.trancount > 0;
      state.trancount = 0;
      state.savepoints = [];
      tokens.push(done(0, was ? TranState.ABORTED : undefined));
    } else if (rollbackTo !== null) {
      const name = unquote(rollbackTo[1] as string);
      const at = state.savepoints.lastIndexOf(name);
      if (state.trancount === 0 || at === -1) {
        tokens.push(
          error(6401, `Cannot rollback ${name} - no transaction or savepoint of that name found.`),
        );
        tokens.push(done(DoneStatus.ERROR));
      } else {
        state.savepoints.length = at + 1;
        tokens.push(done());
      }
    } else if (save !== null) {
      if (state.trancount === 0) {
        tokens.push(
          error(628, "Attempt to issue 'SAVE TRANsaction' when there is no active transaction."),
        );
        tokens.push(done(DoneStatus.ERROR));
      } else {
        state.savepoints.push(unquote(save[1] as string));
        tokens.push(done());
      }
    } else if (isolation !== null) {
      state.isolation = Number(isolation[1]);
      tokens.push(done());
    } else if (use !== null) {
      const database = unquote(use[1] as string);
      tokens.push(envChangeBytes('le', EnvChangeType.DATABASE, database, state.database));
      state.database = database;
      tokens.push(done());
    } else if (statement === 'fail') {
      tokens.push(error(2601, 'Attempt to insert duplicate key row', 14));
      tokens.push(
        done(DoneStatus.ERROR, state.trancount > 0 ? TranState.STATEMENT_ABORTED : undefined),
      );
    } else if (statement === 'deadlock') {
      const was = state.trancount > 0;
      state.trancount = 0;
      state.savepoints = [];
      tokens.push(
        error(
          1205,
          'Your server command was deadlocked and has been chosen as deadlock victim.',
          13,
        ),
      );
      // The batch stops here: this DONE ends the response.
      tokens.push(
        doneBytes('le', DoneStatus.ERROR, 0, {
          tranState: was ? TranState.ABORTED : TranState.COMPLETED,
        }),
      );
      return tokens;
    } else {
      tokens.push(done());
    }
  }
  return tokens;
}
