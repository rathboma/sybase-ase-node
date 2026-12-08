// Checking a request's arguments and options, for the connection and the
// pool alike: one set of rules and messages, whichever object the call
// was made on. A pool checks before it takes a connection, so a wrong
// call fails at once instead of waiting for one; the connection checks
// again, as it is called directly too.

import {
  checkErrorMode,
  checkHighWaterMark,
  checkKnownOptions,
  checkOptionsObject,
  checkRowMode,
  checkSignal,
  checkTimeout,
  type OptionNames,
} from './check.ts';
import type {
  BatchOptions,
  BeginTransactionOptions,
  PingOptions,
  ProcedureOptions,
  RequestOptions,
  RollbackOptions,
  TransactionOptions,
} from './result.ts';
import type { ResultOptions } from './session/session.ts';
import { checkIsolationLevel, type IsolationLevel } from './session/transaction.ts';
import { isStatement, type Statement } from './sql/statement.ts';
import { resolveTypeMapping, type TypeMapping } from './types/type-options.ts';

/** The options a request takes (`query()`, `execute()`, `executeMany()`...). */
export const WAIT_OPTIONS: OptionNames<PingOptions> = { signal: true, timeoutMs: true };
export const REQUEST_OPTIONS: OptionNames<RequestOptions> = {
  ...WAIT_OPTIONS,
  rowMode: true,
  types: true,
  errors: true,
  highWaterMark: true,
};
export const PROCEDURE_OPTIONS: OptionNames<ProcedureOptions> = {
  ...REQUEST_OPTIONS,
  recompile: true,
};
export const BATCH_OPTIONS: OptionNames<BatchOptions> = {
  ...WAIT_OPTIONS,
  types: true,
  errors: true,
};
export const BEGIN_OPTIONS: OptionNames<BeginTransactionOptions> = {
  ...WAIT_OPTIONS,
  isolationLevel: true,
};
export const ROLLBACK_OPTIONS: OptionNames<RollbackOptions> = { ...WAIT_OPTIONS, savepoint: true };
export const TRANSACTION_OPTIONS: OptionNames<TransactionOptions> = { isolationLevel: true };

/**
 * What `options` says about a request's results, checked (throws what
 * the request would fail with: an option `known` doesn't name is a
 * `TypeError`), `defaults` filling in its `types`.
 */
export function resultOptionsOf(
  options: RequestOptions | undefined,
  defaults: TypeMapping,
  known: Readonly<Record<string, true>> = REQUEST_OPTIONS,
): ResultOptions {
  checkOptions(options, known);
  const rowMode = options?.rowMode === undefined ? undefined : checkRowMode(options.rowMode);
  const types = resolveTypeMapping(options?.types, defaults);
  const errors = options?.errors === undefined ? undefined : checkErrorMode(options.errors);
  const highWaterMark =
    options?.highWaterMark === undefined ? undefined : checkHighWaterMark(options.highWaterMark);
  return { rowMode, types, errors, highWaterMark, ...waitOptions(options, known) };
}

/** Throws a `TypeError` unless `options` is an object, or left out, naming only options of `known`. */
export function checkOptions(
  options: object | undefined,
  known: Readonly<Record<string, true>>,
): void {
  checkOptionsObject(options);
  if (options !== undefined) checkKnownOptions('options', options, known);
}

/**
 * Throws a `TypeError` unless `sql` is a string, or a `Statement` from the
 * `sql` tag without `params` (it carries its own).
 */
export function checkSql(sql: unknown, params: unknown): asserts sql is string | Statement {
  if (typeof sql === 'string') return;
  if (!isStatement(sql)) {
    throw new TypeError('sql must be a string, or a Statement from the sql tag');
  }
  if (params !== undefined) {
    throw new TypeError('a Statement carries its own parameters: leave params out');
  }
}

/** Throws a `TypeError` unless `procedure` is a non-empty string and `options.recompile` a boolean, if given. */
export function checkProcedureArgs(
  procedure: unknown,
  options: ProcedureOptions | undefined,
): void {
  if (typeof procedure !== 'string' || procedure === '') {
    throw new TypeError('procedure must be the name of a procedure, a non-empty string');
  }
  const recompile = options?.recompile;
  if (recompile !== undefined && typeof recompile !== 'boolean') {
    throw new TypeError(`options.recompile must be a boolean, not ${typeof recompile}`);
  }
}

/** Throws a `TypeError` unless `executeMany()` got SQL text and an array of rows. */
export function checkBatchArgs(sql: unknown, rows: unknown): void {
  if (typeof sql !== 'string') throw new TypeError('sql must be a string');
  if (!Array.isArray(rows)) {
    throw new TypeError('rows must be an array of rows of values: arrays, or objects');
  }
}

/** Throws a `TypeError` unless `fn` is a function. */
export function checkFunction(fn: unknown): void {
  if (typeof fn !== 'function') throw new TypeError('fn must be a function');
}

/** `options.isolationLevel`, checked, and that `options` names only options of `known`. */
export function isolationOf(
  options: TransactionOptions | undefined,
  known: Readonly<Record<string, true>> = TRANSACTION_OPTIONS,
): IsolationLevel | undefined {
  checkOptions(options, known);
  const level = options?.isolationLevel;
  return level === undefined ? undefined : checkIsolationLevel('isolationLevel', level);
}

/** `options.signal` and `options.timeoutMs`, checked, and that `options` names only options of `known`. */
export function waitOptions(
  options: PingOptions | undefined,
  known: Readonly<Record<string, true>>,
): PingOptions {
  checkOptions(options, known);
  const signal = options?.signal === undefined ? undefined : checkSignal(options.signal);
  const timeoutMs =
    options?.timeoutMs === undefined ? undefined : checkTimeout('timeoutMs', options.timeoutMs);
  return { signal, timeoutMs };
}
