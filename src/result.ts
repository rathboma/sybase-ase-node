// What a query or a procedure call returns (docs/research/ecosystem.md
// §4.3): its result sets, row counts, messages, return status and output
// parameters, and the options that shape the rows.

import type { ServerMessage } from './errors.ts';
import type { ColumnMetadata } from './types/column-metadata.ts';
import type { TypeOptions } from './types/type-options.ts';

/**
 * A row in `object` mode: the values by column name. Where two columns
 * share a name (`select a.id, b.id`), the later one wins; an unnamed
 * expression's name is the empty string.
 */
export type Row = Record<string, unknown>;

/**
 * How rows come back: `object` ({@link Row}) or `array` (the values in
 * column order, which keeps every column whatever its name).
 */
export type RowMode = 'object' | 'array';

/** Options for one request. */
export interface RequestOptions {
  /** Default: the connection's `rowMode`, `object` unless set. */
  readonly rowMode?: RowMode | undefined;
  /**
   * What 64-bit integers, decimals and dates decode to. Each choice made
   * here overrides the connection's (`ConnectOptions.types`); the rest
   * are the connection's.
   */
  readonly types?: TypeOptions | undefined;
}

/** Options for one procedure call. */
export interface ProcedureOptions extends RequestOptions {
  /**
   * Compile a new plan for this call, as `exec ... with recompile` does,
   * rather than reuse the procedure's cached one (03 §3.1).
   */
  readonly recompile?: boolean | undefined;
}

/** The rows of one `select` (or other statement that returns rows). */
export interface ResultSet<R = Row> {
  /** The columns, without the hidden ones the server adds in browse mode. */
  readonly columns: readonly ColumnMetadata[];
  readonly rows: R[];
}

export interface QueryResult<R = Row> {
  /**
   * One per statement that returned rows, even none, in order. Statements
   * that return no rows (DML, `set`, `print`...) have none.
   */
  readonly resultSets: ResultSet<R>[];
  /** The first result set's rows, or none. */
  readonly rows: R[];
  /**
   * A count for each statement the server reported one for, in order,
   * statements inside procedures included: the rows changed by DML, the
   * rows a `select` returned (its COMPUTE rows too, which `resultSets`
   * leaves out) or assigned (`select @v = ...`), and inside a procedure
   * statements such as `return`. Not one per statement: DDL, `set`,
   * `print` and everything under `set nocount on` give none.
   */
  readonly rowCounts: number[];
  /** Every message, in order: `print`, warnings and errors. */
  readonly messages: ServerMessage[];
  /** The `return` status of the last procedure the batch ran, if any. */
  readonly returnStatus?: number;
  /**
   * A procedure call's output parameters ({@link ProcedureResult}), also in
   * a `ServerError`'s `partial`; a query has none.
   */
  readonly outputParams?: Record<string, unknown>;
}

/** What a procedure call returns: a {@link QueryResult}, and the procedure's output parameters. */
export interface ProcedureResult<R = Row> extends QueryResult<R> {
  /**
   * The procedure's `return` status: 0 when it has no `return`, negative
   * when the server couldn't run it (-6 for a missing procedure or
   * parameter). ASE always sends one for a call.
   */
  readonly returnStatus?: number;
  /**
   * The values of the parameters given as output (`sql.Output(type)`), as
   * the procedure left them, keyed as `params` gives them: by name for an
   * object (`{ total: sql.Output(sql.Int) }` → `{ total: 42 }`), by index
   * for an array (`[5, sql.Output(sql.Int)]` → `{ 1: 42 }`). Empty when
   * there are none, and when the procedure stopped before returning them.
   */
  readonly outputParams: Record<string, unknown>;
}
