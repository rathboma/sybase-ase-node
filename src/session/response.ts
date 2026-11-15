// A response's tokens → what the application sees (docs/protocol/03 §3.3,
// §5.4-5.7, §6.3). The ResponseReader turns tokens into result events as
// the packets arrive and hands them to a sink: the Execution's event queue
// when the application streams, a ResultCollector when it wants the whole
// QueryResult. A response is never held as tokens and rows at once.

import type { ServerError, ServerMessage } from '../errors.ts';
import type { Token } from '../protocol/tokens/decoders.ts';
import { hasError, hasMore, inTransaction, rowCount } from '../protocol/tokens/done.ts';
import { EedStatus } from '../protocol/tokens/eed.ts';
import type { ParamFormat } from '../protocol/tokens/paramfmt.ts';
import { ColumnStatus } from '../protocol/tokens/rowfmt.ts';
import type { DoneEvent, QueryResult, ResultSet, Row, RowMode } from '../result.ts';
import { type ColumnMetadata, columnMetadata } from '../types/column-metadata.ts';
import type { Value } from '../types/values.ts';
import { requestError, serverMessage } from './messages.ts';

/** Where a {@link ResponseReader} puts what a response returns, in order. */
export interface ResultSink {
  /** A result set starts: its visible columns. Its rows follow. */
  columns(columns: readonly ColumnMetadata[]): void;
  /** A row of the current result set, as the row mode makes it. */
  row(row: unknown): void;
  done(done: DoneEvent): void;
  message(message: ServerMessage): void;
  returnStatus(value: number): void;
}

/** How rows of the current result set are made. */
interface Current {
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

/**
 * Reads a response token by token into a {@link ResultSink}, keeping
 * what decides how the request went: every message, whether a statement
 * failed, and the output parameters of the last procedure.
 */
export class ResponseReader {
  /** Every message so far, in order: `print`, warnings and errors. */
  readonly messages: ServerMessage[] = [];
  private readonly rowMode: RowMode;
  private readonly sink: ResultSink;
  private failed = false;
  private outputs: OutputParam[] = [];
  /** The format of the output parameters' PARAMS. */
  private outputFormat: readonly ParamFormat[] | undefined;
  /** In an EED's extra data: its PARAMFMT and PARAMS, up to the next DONE (03 §6.1). */
  private eedData = false;
  private current: Current | undefined;

  constructor(rowMode: RowMode, sink: ResultSink) {
    this.rowMode = rowMode;
    this.sink = sink;
  }

  push(token: Token): void {
    switch (token.type) {
      case 'ROW':
        if (this.current !== undefined) this.sink.row(this.row(this.current, token.values));
        break;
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
        this.current = { visible, names: columns.map((c) => c.name) };
        this.sink.columns(columns);
        break;
      }
      case 'DONE':
      case 'DONEPROC':
      case 'DONEINPROC': {
        const error = hasError(token);
        if (error) this.failed = true;
        this.eedData = false;
        const count = rowCount(token);
        this.sink.done({
          kind: 'done',
          ...(count !== undefined && { rowCount: count }),
          more: hasMore(token),
          error,
          inTransaction: inTransaction(token),
        });
        break;
      }
      case 'RETURNSTATUS':
        // A procedure's output parameters follow its status (03 §3.3):
        // those of the last procedure count.
        this.outputs = [];
        this.outputFormat = undefined;
        this.sink.returnStatus(token.value);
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
        if (message !== undefined) {
          this.messages.push(message);
          this.sink.message(message);
        }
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

  /**
   * The error the response stands for, with `partial` attached, or
   * `undefined` when it succeeded (03 §5.7, §6.3).
   */
  error(partial?: QueryResult<unknown>): ServerError | undefined {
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

/** Keeps everything a response returns, for its {@link QueryResult}. */
export class ResultCollector implements ResultSink {
  private readonly resultSets: ResultSet<unknown>[] = [];
  private readonly rowCounts: number[] = [];
  private rows: unknown[] | undefined;
  private status: number | undefined;

  columns(columns: readonly ColumnMetadata[]): void {
    const rows: unknown[] = [];
    this.resultSets.push({ columns, rows });
    this.rows = rows;
  }

  row(row: unknown): void {
    this.rows?.push(row);
  }

  done(done: DoneEvent): void {
    if (done.rowCount !== undefined) this.rowCounts.push(done.rowCount);
  }

  message(): void {
    // The reader keeps them, for the error too.
  }

  returnStatus(value: number): void {
    this.status = value;
  }

  /** What the response returned so far, with its `messages`. */
  result<R>(messages: ServerMessage[]): QueryResult<R> {
    const resultSets = this.resultSets as ResultSet<R>[];
    return {
      resultSets,
      rows: resultSets[0]?.rows ?? [],
      rowCounts: this.rowCounts,
      messages,
      ...(this.status !== undefined && { returnStatus: this.status }),
    };
  }
}

/** A reader into a collector: a response straight to its {@link QueryResult}. */
export class ResponseBuilder {
  private readonly reader: ResponseReader;
  private readonly collector = new ResultCollector();

  constructor(rowMode: RowMode) {
    this.reader = new ResponseReader(rowMode, this.collector);
  }

  push(token: Token): void {
    this.reader.push(token);
  }

  /** See {@link ResponseReader.outputParams}. */
  get outputParams(): readonly OutputParam[] {
    return this.reader.outputParams;
  }

  /** What the response returned, errors or not. */
  result<R>(): QueryResult<R> {
    return this.collector.result<R>(this.reader.messages);
  }

  /** The error the response stands for, with `partial` attached (by default the results). */
  error(partial: QueryResult<unknown> = this.result()): ServerError | undefined {
    return this.reader.error(partial);
  }
}
