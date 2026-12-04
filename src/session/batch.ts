// Reading the response to a batched language command (`executeMany()`,
// docs/protocol/03 §2.3): which DONE ends which row, each row's count, and
// which row each error belongs to. The batch may go as several requests,
// one after the other; the tracker is told where each one starts.
//
// What ASE 16.0 and 15.7 send (LIVE, 03 §2.3):
//
// - A row that runs: `DONE(MORE|COUNT)`, the last row's without MORE.
//   Under `set nocount on`, no COUNT.
// - A row whose statement fails (duplicate key, constraint, NULL into a
//   NOT NULL column): the error's EED, its extra data ended by a
//   `DONE(MORE)` that ends no row, `EED 3621` "Command has been aborted",
//   then the row's `DONE(ERROR|COUNT)` with count 0. The next rows run.
// - An error that aborts the batch (a conversion error, an arithmetic
//   overflow): the EED, then `DONE(ERROR)` without MORE, ending the row
//   that failed. No later row runs; a transaction open is rolled back.
// - A trigger's statements: DONEINPROC tokens, inside the row.
// - `rollback transaction` in a trigger: the row ends with a final DONE,
//   no error, and no later row runs.
// - A statement that doesn't compile (a missing table or column, a
//   varchar for an int column): the error, then `DONE(MORE|ERROR)`
//   without COUNT and without the 3621 a failed row has, then a final
//   DONE, or error 16817 and `DONE(ERROR)`. No row runs. Some (a syntax
//   error, error 16816 for anything but one DML statement) end with one
//   `DONE(ERROR)`, as an error that aborts the batch in its first row
//   does: those are taken for the first row's. The transaction state in
//   these DONEs is the one before the request, so it can't tell them
//   apart.

import type { ServerMessage } from '../errors.ts';
import type { Token } from '../protocol/tokens/decoders.ts';
import {
  type DoneToken,
  hasError,
  hasMore,
  isAttentionAck,
  rowCount,
} from '../protocol/tokens/done.ts';
import { EedStatus } from '../protocol/tokens/eed.ts';
import type { BatchRowError } from '../result.ts';
import { isErrorMessage, serverMessage } from './messages.ts';

/** "Command has been aborted": the server ran the row's statement and it failed. */
const COMMAND_ABORTED = 3621;

const NO_MESSAGE: ServerMessage = {
  number: 0,
  severity: 0,
  state: 0,
  message: 'the server reported an error without a message',
  line: 0,
};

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
  /** In an EED's extra data, which a DONE that ends no row closes (03 §6.1). */
  private eedData = false;
  /** The current row's errors so far, and its last message. */
  private rowErrorCount = 0;
  private last: ServerMessage | undefined;
  /** The current row's statement ran, and was aborted (message 3621). */
  private aborted = false;

  /** A request with rows `first` to `first + count - 1` is about to be sent. */
  startRequest(first: number, count: number): void {
    this.first = first;
    this.count = count;
    this.ended = 0;
    this.eedData = false;
    this.rowErrorCount = 0;
    this.last = undefined;
    this.aborted = false;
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
    const message = serverMessage(token);
    if (message === undefined) return;
    if (token.type === 'EED' && (token.status & EedStatus.FOLLOWS) !== 0) this.eedData = true;
    this.last = message;
    if (message.number === COMMAND_ABORTED) this.aborted = true;
    if (isErrorMessage(message)) {
      this.rowErrors.push({ row: this.row, error: message });
      this.rowErrorCount += 1;
    }
  }

  private done(token: DoneToken): void {
    if (this.eedData) {
      this.eedData = false;
      return;
    }
    if (this.stopped || isAttentionAck(token)) return;
    const failed = hasError(token);
    const compileError = failed && hasMore(token) && rowCount(token) === undefined && !this.aborted;
    if (compileError && this.ended === 0) {
      // It never compiled: its errors are the statement's, not a row's.
      for (let i = this.rowErrors.length - this.rowErrorCount; i < this.rowErrors.length; i++) {
        this.rowErrors[i] = { row: undefined, error: (this.rowErrors[i] as BatchRowError).error };
      }
      if (this.rowErrorCount === 0)
        this.rowErrors.push({ row: undefined, error: this.last ?? NO_MESSAGE });
      this.stopped = true;
      return;
    }
    if (this.ended < this.count) {
      if (failed && this.rowErrorCount === 0) {
        this.rowErrors.push({ row: this.row, error: this.last ?? NO_MESSAGE });
      }
      this.rowCounts[this.row] = countOf(token, failed);
      this.ended += 1;
      this.rowErrorCount = 0;
      this.last = undefined;
      this.aborted = false;
    }
    if (!hasMore(token) && this.ended < this.count) this.stopped = true;
  }
}

/** The row's count: as counted, else 0 for a failed row, -1 when the server didn't count. */
function countOf(done: DoneToken, failed: boolean): number {
  return rowCount(done) ?? (failed ? 0 : -1);
}
