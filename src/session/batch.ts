// A batched language command (`executeMany()`, docs/protocol/03 §2.4): its
// rows packed into requests, sent through the session's request path, and
// the reading of the responses: which DONE ends which row, each row's
// count, and which row each error belongs to. The batch may go as several
// requests, one after the other; the tracker is told where each one starts.
//
// What ASE 16.0 and 15.7 send (LIVE, 03 §2.4):
//
// - A row that runs: `DONE(MORE|COUNT)`, the last row's without MORE.
//   Under `set nocount on`, no COUNT.
// - A row whose statement fails (duplicate key, constraint, NULL into a
//   NOT NULL column): the error's EED, its extra data ended by a
//   `DONE(MORE)` that ends no row, `EED 3621` "Command has been aborted",
//   then the row's `DONE(ERROR|COUNT)` with count 0. The next rows run.
//   A row aborted with severity-10 messages only (3624 truncation) has the
//   3621 but no ERROR bit: it failed too.
// - An error that aborts the batch (a conversion error, an arithmetic
//   overflow): the EED, then `DONE(ERROR)` without MORE, ending the row
//   that failed. No later row runs; a transaction open is rolled back.
// - A trigger's statements: DONEINPROC tokens, inside the row.
// - `rollback transaction` in a trigger: the trigger's DONEINPROCs go
//   from TranState 1 to 3, the row ends with a final DONE, no message, and
//   no later row runs. An error in a trigger's statement ends the row the
//   same way, its message in the row.
// - A statement that doesn't compile (a missing table or column, a
//   varchar for an int column): the error, then `DONE(MORE|ERROR)`
//   without COUNT and without the 3621 a failed row has, then a final
//   DONE, or error 16817 and `DONE(ERROR)`. No row runs. Some (a syntax
//   error, error 16816 for anything but one DML statement) end with one
//   `DONE(ERROR)`, as an error that aborts the batch in its first row
//   does: told apart by the error (severity 15, or 16816). The transaction state in
//   these DONEs is the one before the request, so it can't tell them
//   apart.

import { AseError, ServerError, type ServerMessage } from '../errors.ts';
import { RequestCapability } from '../protocol/capabilities.ts';
import { encodeLanguageBatch, type LanguageParamsOptions } from '../protocol/requests/language.ts';
import type { Token } from '../protocol/tokens/decoders.ts';
import {
  type DoneToken,
  hasError,
  hasMore,
  isAttentionAck,
  rowCount,
  TranState,
} from '../protocol/tokens/done.ts';
import type { ParamFormat } from '../protocol/tokens/paramfmt.ts';
import type { BatchResult, BatchRowError, QueryResult } from '../result.ts';
import { DataType } from '../types/datatypes.ts';
import { type EncodedRows, encodeParamRows } from '../types/param-batch.ts';
import type { RequestEncoder } from './encode.ts';
import { EedExtraData, isErrorMessage, NO_MESSAGE, serverMessage } from './messages.ts';
import type { BatchHooks, RequestStreamer } from './turn.ts';
import type { BatchRequest, SessionConfig } from './types.ts';

/** "Command has been aborted": the server ran the row's statement and it failed. */
const COMMAND_ABORTED = 3621;

/** Error 16816: anything but a single DML statement can't take batched parameters. */
const NOT_SINGLE_DML = 16816;
/** Severity 15: a syntax error, found before anything runs. */
const SYNTAX_SEVERITY = 15;

const ROLLED_BACK: ServerMessage = {
  number: 0,
  severity: 16,
  state: 0,
  message:
    "a trigger rolled the transaction back: this row's statement was undone, and no later row ran",
  line: 0,
};

/** What {@link executeBatch} needs of its session. */
export interface BatchHost {
  readonly config: Pick<SessionConfig, 'types'>;
  /** Queues a request (Session.stream). */
  readonly stream: RequestStreamer;
  /** Builds messages as the session's charset and capabilities are when the request's turn comes. */
  readonly encoder: RequestEncoder;
  /** The payload bytes a packet holds, at the packet size the server set. */
  packetRoom(): number;
  /** The server's version, from its LOGINACK (`16.0.3.x`). */
  serverVersion(): string;
}

/**
 * Runs `request.sql`, one DML statement, once per row of parameters, as
 * a batched language command (03 §2.4), for `Session.executeMany()`:
 * requests of one packet each (or of one row, when a row needs more),
 * one after the other in the same turn, the next sent only while every
 * row so far ran. Resolves with each row's count and errors
 * ({@link BatchTracker}); with `errors: 'throw'`, rejects with a `ServerError` for the first
 * error, its `row` saying which, and the batch's result as `partial`.
 * Every row is encoded, to one format per parameter, before anything is
 * sent: a value that can't be is `EPARAM` (src/types/param-batch.ts),
 * as is a server that didn't grant batched parameters (request
 * capability 99).
 */
export function executeBatch(host: BatchHost, request: BatchRequest): Promise<BatchResult> {
  const { encoder } = host;
  const { rows, errors = 'throw', types = host.config.types } = request;
  const tracker = new BatchTracker();
  let starts: number[] = [];
  const encode = (): Buffer[] => {
    if (!encoder.grants(RequestCapability.REQ_LANG_BATCH)) {
      throw new AseError(
        'EPARAM',
        `the server can't run a statement once per row: it didn't grant request capability ${RequestCapability.REQ_LANG_BATCH} (REQ_LANG_BATCH). Run the rows one by one`,
      );
    }
    const text = encoder.text(request.sql);
    const encoded = encodeParamRows(rows, encoder.paramContext(types));
    const room = host.packetRoom();
    // ASE 16.0 SP03 dies on a NULL numeric leading a request; 15.7 doesn't (03 §2.4).
    const major = Number.parseInt(host.serverVersion(), 10);
    const nullNumericLeads = major < 16;
    const packed = packBatch(text, encoded, encoder.options(), room, nullNumericLeads);
    starts = packed.starts;
    return packed.payloads;
  };
  const hooks: BatchHooks = {
    observe: (token) => tracker.push(token),
    proceed: (index) => {
      if (tracker.stopped) return false;
      const first = starts[index] as number;
      tracker.startRequest(first, (starts[index + 1] as number) - first);
      return true;
    },
  };
  const execution = host.stream<never>(
    encode,
    request.sql,
    { ...request, errors: 'report' },
    { batch: hooks },
  );
  const resultOf = (collected: QueryResult<never>): BatchResult => ({
    ...collected,
    rowCounts: tracker.rowCounts,
    statementCounts: [...tracker.rowCounts],
    rowsRun: tracker.rowCounts.length,
    rowErrors: tracker.rowErrors,
  });
  return execution.collect().then(
    (collected) => {
      const result = resultOf(collected);
      const failure = tracker.rowErrors[0];
      if (errors === 'throw' && failure !== undefined) {
        throw new ServerError(failure.error, {
          messages: collected.messages,
          partial: result,
          row: failure.row,
        });
      }
      return result;
    },
    (error: unknown) => {
      // Cut short (a cancel, a timeout, the connection lost): the rows
      // counted so far ran, which the caller needs to know to go on.
      // A new error: `error` may be shared (the session's close reason,
      // the caller's own from destroy()), and isn't ours to change.
      if (
        error instanceof AseError &&
        !(error instanceof ServerError) &&
        error.partial === undefined
      ) {
        // Its cause as query()'s would be (the signal's reason, the socket
        // error), or the error itself when it has none (destroy(mine)).
        throw new AseError(error.code, error.message, {
          cause: error.cause ?? error,
          partial: resultOf({
            resultSets: [],
            rows: [],
            rowCounts: [],
            statementCounts: [],
            messages: [],
          }),
        });
      }
      throw error;
    },
  );
}

/**
 * The batch's rows packed into requests (03 §2.4, D47): each fits in a
 * packet of `room` bytes of payload, or holds one row, when a row needs
 * more. ASE 15.7 reads the packets after the one where a row stopped the
 * batch as requests of their own, so row data there could run as SQL.
 * `starts` holds the first row of each request, then the row count.
 *
 * ASE 16.0 SP03 ends the session when the first row of a batched request
 * has a NULL numeric or decimal parameter (LIVE, 03 §2.4); in a later row
 * it's fine, and 15.7 doesn't. With `nullNumericLeads` false (a server of
 * 16.0 or later), a request that such a row leads describes those
 * parameters as INTN, which a NULL is the same byte in, and holds only
 * the rows after it that are NULL there too: one format fits them all.
 */
export function packBatch(
  text: Uint8Array,
  encoded: EncodedRows,
  options: LanguageParamsOptions,
  room: number,
  nullNumericLeads = true,
): { payloads: Buffer[]; starts: number[] } {
  const header = encodeLanguageBatch(text, encoded.formats, [], options).length;
  const payloads: Buffer[] = [];
  const starts: number[] = [];
  const nullsOf = (row: number): readonly number[] => encoded.nullNumeric[row] ?? [];
  let first = 0;
  while (first < encoded.rows.length) {
    const nulls = nullNumericLeads ? [] : nullsOf(first);
    const formats =
      nulls.length === 0
        ? encoded.formats
        : encoded.formats.map((format, j) => (nulls.includes(j) ? nullInt(format) : format));
    let end = first + 1;
    // An INTN format is no longer than the numeric one it stands for.
    let size = header + 1 + (encoded.rows[first] as Buffer).length;
    while (end < encoded.rows.length) {
      if (nulls.length > 0 && !nulls.every((j) => nullsOf(end).includes(j))) break;
      size += 1 + (encoded.rows[end] as Buffer).length;
      if (size > room) break;
      end += 1;
    }
    starts.push(first);
    payloads.push(encodeLanguageBatch(text, formats, encoded.rows.slice(first, end), options));
    first = end;
  }
  starts.push(first);
  return { payloads, starts };
}

/** How a NULL numeric parameter is described when its row leads a request (see `packBatch`). */
function nullInt({ name, status, locale }: ParamFormat): ParamFormat {
  return { name, status, locale, userType: 0, dataType: DataType.INTN, length: 4 };
}

/** Counts and errors by row, from the tokens of a batch's responses. */
export class BatchTracker {
  /** Each row's count, by row index, for the rows that ran. */
  readonly rowCounts: number[] = [];
  readonly rowErrors: BatchRowError[] = [];
  /** A request ended before all its rows ran: send no more. */
  stopped = false;
  /** The current request's rows: the first's index, and how many. */
  private first = 0;
  private count = 0;
  /** Rows of the current request that have ended. */
  private ended = 0;
  /** An EED's extra data, which a DONE that ends no row closes (03 §6.1). */
  private readonly eedData = new EedExtraData();
  /** The current row's errors so far, and its last message. */
  private rowErrorCount = 0;
  private last: ServerMessage | undefined;
  /** The current row's statement ran, and was aborted (message 3621). */
  private aborted = false;
  /** The current row's first message other than 3621: what aborted it. */
  private cause: ServerMessage | undefined;
  /** A trigger of the current row ran in a transaction, then rolled it back. */
  private inTrigger = false;
  private rolledBack = false;

  /** A request with rows `first` to `first + count - 1` is about to be sent. */
  startRequest(first: number, count: number): void {
    this.first = first;
    this.count = count;
    this.ended = 0;
    this.eedData.close();
    this.rowErrorCount = 0;
    this.resetRow();
  }

  private resetRow(): void {
    this.rowErrorCount = 0;
    this.last = undefined;
    this.aborted = false;
    this.cause = undefined;
    this.inTrigger = false;
    this.rolledBack = false;
  }

  /** The row being run: the index of the next row to end. */
  private get row(): number {
    return this.first + this.ended;
  }

  push(token: Token): void {
    if (token.type === 'DONE') {
      this.done(token);
      return;
    }
    if (this.stopped) return;
    if (token.type === 'DONEINPROC' || token.type === 'DONEPROC') {
      // A trigger's statements: in the row's transaction, unless it rolled it back.
      if (token.tranState === TranState.IN_PROGRESS) this.inTrigger = true;
      else if (token.tranState === TranState.ABORTED && this.inTrigger) this.rolledBack = true;
      return;
    }
    const message = serverMessage(token);
    if (message === undefined) return;
    this.eedData.token(token);
    this.last = message;
    if (message.number === COMMAND_ABORTED) this.aborted = true;
    else this.cause ??= message;
    if (isErrorMessage(message)) {
      this.rowErrors.push({ row: this.row, error: message });
      this.rowErrorCount += 1;
    }
  }

  private done(token: DoneToken): void {
    if (this.eedData.close()) return;
    if (this.stopped || isAttentionAck(token)) return;
    const flagged = hasError(token);
    const counted = rowCount(token) !== undefined;
    if (this.ended === 0 && flagged && !counted && !this.aborted && this.notCompiled(token)) {
      // It never compiled: its errors are the statement's, not a row's.
      for (let i = this.rowErrors.length - this.rowErrorCount; i < this.rowErrors.length; i++) {
        this.rowErrors[i] = { row: undefined, error: (this.rowErrors[i] as BatchRowError).error };
      }
      if (this.rowErrorCount === 0)
        this.rowErrors.push({ row: undefined, error: this.last ?? NO_MESSAGE });
      this.stopped = true;
      return;
    }
    if (this.ended >= this.count) return;
    if (token.tranState === TranState.ABORTED && this.inTrigger) this.rolledBack = true;
    const failed = flagged || this.aborted || this.rolledBack;
    if (failed && this.rowErrorCount === 0) {
      const error = this.aborted
        ? (this.cause ?? this.last)
        : this.rolledBack
          ? ROLLED_BACK
          : this.last;
      this.rowErrors.push({ row: this.row, error: error ?? NO_MESSAGE });
    }
    this.rowCounts[this.row] = failed ? 0 : countOf(token);
    this.ended += 1;
    // The batch stopped here: before its last row, or at it with an error
    // that aborts the batch (no 3621, no count) or a trigger's rollback,
    // which the next request mustn't run past.
    const stops =
      this.ended < this.count
        ? !hasMore(token)
        : this.rolledBack || (!counted && !this.aborted && (flagged || this.rowErrorCount > 0));
    this.resetRow();
    if (stops) this.stopped = true;
  }

  /**
   * The request failed before running a row: `DONE(MORE|ERROR)` (a
   * missing table, a column), or one final `DONE(ERROR)` after a syntax
   * error or 16816, which a batch-aborting error in the first row would
   * also give but for its number.
   */
  private notCompiled(token: DoneToken): boolean {
    if (hasMore(token)) return true;
    const errors = this.rowErrors.slice(this.rowErrors.length - this.rowErrorCount);
    return (
      errors.length > 0 &&
      errors.every(
        ({ error }) => error.severity === SYNTAX_SEVERITY || error.number === NOT_SINGLE_DML,
      )
    );
  }
}

/** The row's count: as counted, else -1 (the server didn't count: `set nocount on`). */
function countOf(done: DoneToken): number {
  return rowCount(done) ?? -1;
}
