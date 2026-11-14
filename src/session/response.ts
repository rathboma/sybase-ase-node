// A response's tokens → the QueryResult the application sees
// (docs/protocol/03 §3.3, §5.4-5.7, §6.3). Fed token by token as the
// packets arrive, so a response is never held as tokens and rows at once.

import type { ServerError, ServerMessage } from '../errors.ts';
import type { Token } from '../protocol/tokens/decoders.ts';
import { hasError, rowCount } from '../protocol/tokens/done.ts';
import { EedStatus } from '../protocol/tokens/eed.ts';
import type { ParamFormat } from '../protocol/tokens/paramfmt.ts';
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

/** An output parameter of a procedure, as the server returned it. */
export interface OutputParam {
  /** `@name` when the call named its parameters, else empty (03 §3.3). */
  readonly name: string;
  readonly value: Value;
}

export class ResponseBuilder {
  private readonly rowMode: RowMode;
  private readonly resultSets: ResultSet<unknown>[] = [];
  private readonly rowCounts: number[] = [];
  private readonly messages: ServerMessage[] = [];
  private returnStatus: number | undefined;
  private outputs: OutputParam[] = [];
  /** The format of the output parameters' PARAMS. */
  private outputFormat: readonly ParamFormat[] | undefined;
  /** In an EED's extra data: its PARAMFMT and PARAMS, up to the next DONE (03 §6.1). */
  private eedData = false;
  private current: Current | undefined;
  private failed = false;

  constructor(rowMode: RowMode) {
    this.rowMode = rowMode;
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
        this.eedData = false;
        break;
      }
      case 'RETURNSTATUS':
        // A procedure's output parameters follow its status (03 §3.3):
        // those of the last procedure count.
        this.returnStatus = token.value;
        this.outputs = [];
        this.outputFormat = undefined;
        break;
      case 'PARAMFMT':
      case 'PARAMFMT2':
        // An EED's extra data is the message's, not output parameters (03 §6.1).
        if (!this.eedData) this.outputFormat = token.params;
        break;
      case 'PARAMS':
        if (!this.eedData && this.outputFormat !== undefined) {
          const { values } = token;
          for (const [i, format] of this.outputFormat.entries()) {
            this.outputs.push({ name: format.name, value: values[i] ?? null });
          }
        }
        break;
      case 'RETURNVALUE':
        // One output parameter, the legacy way: without WIDETABLE (03 §3.3).
        this.outputs.push({ name: token.format.name, value: token.value });
        break;
      default: {
        // COMPUTE rows, CONTROL, ORDERBY and browse-mode tokens aren't
        // part of the result yet.
        if (token.type === 'EED' && (token.status & EedStatus.FOLLOWS) !== 0) this.eedData = true;
        const message = serverMessage(token);
        if (message !== undefined) this.messages.push(message);
      }
    }
  }

  /**
   * The output parameters of the last procedure the response ran, in its
   * declaration order (03 §3.3): those the call flagged as output, from
   * PARAMFMT2 (or PARAMFMT) and PARAMS, or RETURNVALUE tokens.
   */
  get outputParams(): readonly OutputParam[] {
    return this.outputs;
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
   * The error the response stands for, with `partial` attached (by
   * default the results), or `undefined` when it succeeded (03 §5.7, §6.3).
   */
  error(partial: QueryResult<unknown> = this.result()): ServerError | undefined {
    return requestError(this.messages, this.failed, partial);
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
