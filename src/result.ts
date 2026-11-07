// What a query returns (docs/research/ecosystem.md §4.3): its result sets,
// row counts, messages and return status, and the options that shape the
// rows.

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
}
