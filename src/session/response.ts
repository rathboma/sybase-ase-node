// A response's tokens → the QueryResult the application sees
// (docs/protocol/03 §5.4-5.7, §6.3). Fed token by token as the packets
// arrive, so a response is never held as tokens and rows at once.

import type { AseError, ServerMessage } from '../errors.ts';
import type { Token } from '../protocol/tokens/decoders.ts';
import { hasError, inTransaction, rowCount } from '../protocol/tokens/done.ts';
import { ColumnStatus } from '../protocol/tokens/rowfmt.ts';
import type { QueryResult, ResultSet, Row, RowMode } from '../result.ts';
import { columnMetadata } from '../types/column-metadata.ts';
import type { Value } from '../types/values.ts';
import { requestError, serverMessage } from './messages.ts';

/** The result set rows go to, and how to make them. */
interface Current {
  readonly rows: unknown[];
  /** The row-format positions of the visible columns. */
  readonly visible: readonly number[];
  readonly names: readonly string[];
}

export class ResponseBuilder {
  private readonly rowMode: RowMode;
  private readonly resultSets: ResultSet<unknown>[] = [];
  private readonly rowCounts: number[] = [];
  private readonly messages: ServerMessage[] = [];
  private returnStatus: number | undefined;
  private current: Current | undefined;
  private failed = false;
  private open = false;

  constructor(rowMode: RowMode) {
    this.rowMode = rowMode;
  }

  /**
   * Whether a transaction was open after the last DONE so far: after the
   * final one, after the request (03 §5.5, §11.4).
   */
  get inTransaction(): boolean {
    return this.open;
  }

  push(token: Token): void {
    switch (token.type) {
      case 'ROWFMT':
      case 'ROWFMT2': {
        // A row format starts a result set, which its DONE ends; ROWs
        // always follow their format, so the format alone delimits them
        // (03 §5.4).
        const visible: number[] = [];
        const columns = token.columns.flatMap((format, index) => {
          if ((format.status & ColumnStatus.HIDDEN) !== 0) return [];
          visible.push(index);
          return [columnMetadata(format, index)];
        });
        const rows: unknown[] = [];
        this.resultSets.push({ columns, rows });
        this.current = { rows, visible, names: columns.map((c) => c.name) };
        break;
      }
      case 'ROW':
        if (this.current !== undefined)
          this.current.rows.push(this.row(this.current, token.values));
        break;
      case 'DONE':
      case 'DONEPROC':
      case 'DONEINPROC': {
        const count = rowCount(token);
        if (count !== undefined) this.rowCounts.push(count);
        if (hasError(token)) this.failed = true;
        this.open = inTransaction(token);
        break;
      }
      case 'RETURNSTATUS':
        this.returnStatus = token.value;
        break;
      default: {
        // The PARAMFMT/PARAMS after an EED with extra data belong to it
        // (03 §6.1); output parameters are M5's. COMPUTE rows, CONTROL,
        // ORDERBY and browse-mode tokens aren't part of the result yet.
        const message = serverMessage(token);
        if (message !== undefined) this.messages.push(message);
      }
    }
  }

  /** What the response returned, errors or not. */
  result<R>(): QueryResult<R> {
    const resultSets = this.resultSets as ResultSet<R>[];
    return {
      resultSets,
      rows: resultSets[0]?.rows ?? [],
      rowCounts: this.rowCounts,
      messages: this.messages,
      ...(this.returnStatus !== undefined && { returnStatus: this.returnStatus }),
    };
  }

  /**
   * The error the response stands for, with the results attached, or
   * `undefined` when it succeeded (03 §5.7, §6.3).
   */
  error(): AseError | undefined {
    return requestError(this.messages, this.failed, this.result());
  }

  private row({ visible, names }: Current, values: readonly Value[]): unknown {
    if (this.rowMode === 'array') return visible.map((i) => values[i]);
    const row: Row = {};
    for (let i = 0; i < visible.length; i++) {
      const name = names[i] as string;
      const value = values[visible[i] as number];
      // `__proto__` would set the prototype, not a property.
      if (name === '__proto__') {
        Object.defineProperty(row, name, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        row[name] = value;
      }
    }
    return row;
  }
}
