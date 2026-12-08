// A response's tokens → what the application sees (docs/protocol/03 §3.3,
// §5.4-5.7, §6.3). The ResponseReader turns tokens into result events as
// the packets arrive and hands them to a sink: the Execution's event queue
// when the application streams, a ResultCollector when it wants the whole
// QueryResult. A response is never held as tokens and rows at once.

import type { ServerError, ServerMessage } from '../errors.ts';
import type { Token } from '../protocol/tokens/decoders.ts';
import { hasError, hasMore, inTransaction, rowCount } from '../protocol/tokens/done.ts';
import type { ParamFormat } from '../protocol/tokens/paramfmt.ts';
import { ColumnStatus } from '../protocol/tokens/rowfmt.ts';
import type { ComputeInfo, DoneEvent, QueryResult, ResultSet, Row, RowMode } from '../result.ts';
import {
  type ColumnMetadata,
  columnMetadata,
  computeColumnMetadata,
} from '../types/column-metadata.ts';
import type { Value } from '../types/values.ts';
import { EedExtraData, isErrorMessage, requestError, serverMessage } from './messages.ts';

/** Where a {@link ResponseReader} puts what a response returns, in order. */
export interface ResultSink {
  /**
   * A result set starts: its visible columns, and what it sums up when its
   * rows are COMPUTE rows. Its rows follow.
   */
  columns(columns: readonly ColumnMetadata[], compute?: ComputeInfo): void;
  /** A row of the current result set, as the row mode makes it. */
  row(row: unknown): void;
  done(done: DoneEvent): void;
  message(message: ServerMessage): void;
  returnStatus(value: number): void;
}

/** How rows of a result set are made. */
interface Current {
  /** The row-format positions of the visible columns. */
  readonly visible: readonly number[];
  readonly names: readonly string[];
}

/** A result set's shape: a row format's, or a compute clause's. */
interface Shape extends Current {
  readonly columns: readonly ColumnMetadata[];
  readonly compute?: ComputeInfo;
}

/** An output parameter of a procedure, as the server returned it. */
export interface OutputParam {
  /** `@name` when the call named its parameters, else empty (03 §3.3). */
  readonly name: string;
  readonly value: Value;
}

/**
 * Reads a response token by token into a {@link ResultSink}, keeping
 * what decides how the request went: the messages, whether a statement
 * failed, and the output parameters of the last procedure.
 */
export class ResponseReader {
  /**
   * The messages so far, in order: `print`, warnings and errors; only the
   * errors after {@link keepErrorsOnly}.
   */
  messages: ServerMessage[] = [];
  private readonly rowMode: RowMode;
  private readonly sink: ResultSink;
  private keepAll = true;
  /** The last message, kept or not: the error when a statement failed without an error-severity one. */
  private last: ServerMessage | undefined;
  private failed = false;
  private outputs: OutputParam[] = [];
  /** The format of the output parameters' PARAMS. */
  private outputFormat: readonly ParamFormat[] | undefined;
  /** An EED's extra data: its PARAMFMT and PARAMS, up to the next DONE (03 §6.1). */
  private readonly eedData = new EedExtraData();
  /** The names of the current row format's columns, hidden ones included, by position. */
  private rowFormatNames: readonly string[] = [];
  /** The current row format's result sets. */
  private main: Shape | undefined;
  /** Its compute clauses' result sets, by compute id. */
  private computes = new Map<number, Shape>();
  /** Their ALTNAME names, by compute id: ASE sends them empty. */
  private altNames = new Map<number, readonly string[]>();
  /** The shape of the result set the rows go to now. */
  private current: Shape | undefined;

  constructor(rowMode: RowMode, sink: ResultSink) {
    this.rowMode = rowMode;
    this.sink = sink;
  }

  push(token: Token): void {
    switch (token.type) {
      case 'ROW':
        if (this.main === undefined) break;
        // After COMPUTE rows, the select's next rows are a result set of their own.
        if (this.current !== this.main) this.start(this.main);
        this.sink.row(this.row(this.main, token.values));
        break;
      case 'ALTROW': {
        const shape = this.computes.get(token.id);
        if (shape === undefined) break;
        if (this.current !== shape) this.start(shape);
        this.sink.row(this.row(shape, token.values));
        break;
      }
      case 'ROWFMT':
      case 'ROWFMT2': {
        // A row format starts a result set, which its DONE ends; ROWs
        // always follow their format, so the format alone delimits them
        // (03 §5.4). Its ALTNAMEs and ALTFMTs come next, before any row
        // (03 §5.3).
        const visible: number[] = [];
        const columns = token.columns.flatMap((format, index) => {
          if ((format.status & ColumnStatus.HIDDEN) !== 0) return [];
          visible.push(index);
          return [columnMetadata(format, index)];
        });
        this.rowFormatNames = token.columns.map((c) =>
          c.label !== '' ? c.label : (c.column ?? ''),
        );
        this.main = { visible, names: columns.map((c) => c.name), columns };
        this.computes.clear();
        this.altNames.clear();
        this.start(this.main);
        break;
      }
      case 'ALTNAME':
        this.altNames.set(token.id, token.names);
        break;
      case 'ALTFMT': {
        // An unnamed expression is named by its 1-based position: `sum(column 2)`.
        const operand = (n: number): string => this.rowFormatNames[n - 1] || `column ${n}`;
        const names = this.altNames.get(token.id) ?? [];
        const columns = token.columns.map((format, i) =>
          computeColumnMetadata(format, i, operand(format.operand), names[i] ?? ''),
        );
        this.computes.set(token.id, {
          visible: columns.map((_, i) => i),
          names: columns.map((c) => c.name),
          columns,
          compute: { id: token.id, by: token.by.map(operand) },
        });
        break;
      }
      case 'DONE':
      case 'DONEPROC':
      case 'DONEINPROC': {
        const error = hasError(token);
        if (error) this.failed = true;
        this.eedData.close();
        const count = rowCount(token);
        this.sink.done({
          kind: 'done',
          token: token.type,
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
        if (!this.eedData.active) this.outputFormat = token.params;
        break;
      case 'PARAMS':
        if (!this.eedData.active && this.outputFormat !== undefined) {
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
        // CONTROL, ORDERBY and browse-mode tokens aren't part of the
        // result yet.
        this.eedData.token(token);
        const message = serverMessage(token);
        if (message !== undefined) {
          this.last = message;
          if (this.keepAll || isErrorMessage(message)) this.messages.push(message);
          this.sink.message(message);
        }
      }
    }
  }

  /**
   * From now on keeps only the error-severity messages, and drops the
   * others kept so far: for a reader that gets every message as it comes,
   * so they don't pile up over a long script.
   */
  keepErrorsOnly(): void {
    this.keepAll = false;
    this.messages = this.messages.filter(isErrorMessage);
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
    return requestError(this.messages, this.failed, partial, this.last);
  }

  /** Starts a result set of rows of this shape. */
  private start(shape: Shape): void {
    this.current = shape;
    if (shape.compute === undefined) this.sink.columns(shape.columns);
    else this.sink.columns(shape.columns, shape.compute);
  }

  private row({ visible, names }: Current, values: readonly Value[]): unknown {
    if (this.rowMode === 'array') {
      // The token's array is the row's own: no copy unless some columns are hidden.
      return visible.length === values.length ? values : visible.map((i) => values[i]);
    }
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
  private readonly statementCounts: number[] = [];
  /** The last count inside the procedure running, not yet in {@link statementCounts}. */
  private inProcedure: number | undefined;
  private rows: unknown[] | undefined;
  private status: number | undefined;
  /**
   * The first select's rows, every group of them when COMPUTE rows split
   * it: the first result set's own array until a split.
   */
  private firstRows: unknown[] | undefined;
  /** Rows still go to {@link firstRows}: the first select hasn't ended. */
  private inFirst = false;
  /** The last result set holds COMPUTE rows, and no DONE has come since. */
  private afterCompute = false;

  columns(columns: readonly ColumnMetadata[], compute?: ComputeInfo): void {
    const rows: unknown[] = [];
    this.resultSets.push(compute === undefined ? { columns, rows } : { columns, rows, compute });
    this.rows = rows;
    if (compute !== undefined) {
      this.afterCompute = true;
      return;
    }
    // Rows after COMPUTE rows, with no DONE between, are the same select's (03 §5.3).
    const continues = this.afterCompute;
    this.afterCompute = false;
    if (this.firstRows === undefined) {
      this.firstRows = rows;
      this.inFirst = true;
    } else if (this.inFirst && continues) {
      if (this.firstRows === this.resultSets[0]?.rows) this.firstRows = [...this.firstRows];
    } else {
      this.inFirst = false;
    }
  }

  row(row: unknown): void {
    this.rows?.push(row);
    if (
      this.inFirst &&
      !this.afterCompute &&
      this.firstRows !== undefined &&
      this.firstRows !== this.rows
    ) {
      this.firstRows.push(row);
    }
  }

  done(done: DoneEvent): void {
    const count = done.rowCount;
    if (count !== undefined) this.rowCounts.push(count);
    if (done.token === 'DONEINPROC') {
      if (count !== undefined) this.inProcedure = count;
    } else {
      // A procedure (a call, an `exec`, a prepared statement) counts as one
      // statement: its last count, as jConnect's executeUpdate() gives.
      const own = count ?? this.inProcedure;
      if (own !== undefined) this.statementCounts.push(own);
      this.inProcedure = undefined;
    }
    if (this.firstRows !== undefined) this.inFirst = false;
    this.afterCompute = false;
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
      rows: (this.firstRows ?? []) as R[],
      rowCounts: this.rowCounts,
      statementCounts: this.statementCounts,
      messages,
      ...(this.status !== undefined && { returnStatus: this.status }),
    };
  }
}
