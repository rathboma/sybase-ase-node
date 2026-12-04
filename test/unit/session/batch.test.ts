// Reading the responses to a batch (executeMany(), docs/protocol/03 §2.3,
// src/session/batch.ts): which DONE ends which row, each row's count and
// errors, and when the server stopped. Against the responses ASE 16.0 and
// 15.7 sent the driver (test/fixtures/captures/driver/execute-many-*), read
// at every chunk boundary, and against scripted token sequences for what
// the captures can't show (several requests, an excess DONE, a cancel).

import { describe, expect, it } from 'vitest';
import { PacketType } from '../../../src/protocol/packet.ts';
import type { Token } from '../../../src/protocol/tokens/decoders.ts';
import { DoneStatus } from '../../../src/protocol/tokens/done.ts';
import { EedStatus } from '../../../src/protocol/tokens/eed.ts';
import { TokenCode } from '../../../src/protocol/tokens/index.ts';
import { BatchTracker } from '../../../src/session/batch.ts';
import { loadCapture } from '../../helpers/captures.ts';
import { splitBatchRequest } from '../../helpers/params.ts';
import { doneBytes, eedBytes, parseTokens } from '../../helpers/tokens.ts';

const { MORE, ERROR, COUNT, ATTN } = DoneStatus;

/** A row's errors as [row, message number]; `undefined` for the statement's. */
type Errors = [number | undefined, number][];

interface Expected {
  readonly sql: string;
  readonly rowCounts: number[];
  readonly errors: Errors;
  /** The server stopped before the last row. */
  readonly stopped: boolean;
}

/** The batches the recording script sent, in order (README of the captures). */
const SCENARIOS: readonly Expected[] = [
  { sql: 'insert #t values (@p1, @p2)', rowCounts: [1, 1, 1], errors: [], stopped: false },
  // Duplicate key in row 1: the EED's extra data ends in a DONE that ends no row.
  { sql: 'insert #t values (@p1, @p2)', rowCounts: [1, 0, 1], errors: [[1, 2601]], stopped: false },
  // A conversion error aborts the batch in row 1.
  {
    sql: 'insert #t (id) values (convert(int, @p1))',
    rowCounts: [1, 0],
    errors: [[1, 249]],
    stopped: true,
  },
  // Doesn't compile: no row runs.
  { sql: 'insert #nosuch values (@p1)', rowCounts: [], errors: [[undefined, 208]], stopped: true },
  // Doesn't compile, then 16817 aborts the batch.
  {
    sql: 'insert #t (nosuchcol) values (@p1)',
    rowCounts: [],
    errors: [[undefined, 207]],
    stopped: true,
  },
  // One DONE(ERROR): taken for the first row's, as an abort there looks the same.
  { sql: 'insert #t (id) valuesx (@p1)', rowCounts: [0], errors: [[0, 102]], stopped: true },
  { sql: 'select @p1', rowCounts: [0], errors: [[0, 16816]], stopped: true },
  { sql: 'update #t set v = @p1 where id >= @p2', rowCounts: [6, 0], errors: [], stopped: false },
  // A trigger's raiserror: an error in row 1, which ran (DONEINPROC tokens inside rows).
  {
    sql: 'insert batch_trig values (@p1)',
    rowCounts: [1, 1, 1],
    errors: [[1, 20001]],
    stopped: false,
  },
  // A trigger's rollback transaction stops the batch in row 1, without an error.
  { sql: 'insert batch_trig values (@p1)', rowCounts: [1, -1], errors: [], stopped: true },
  // Under set nocount on: no COUNT bits.
  { sql: 'insert #nosuch values (@p1)', rowCounts: [], errors: [[undefined, 208]], stopped: true },
  {
    sql: 'insert #t values (@p1, @p2)',
    rowCounts: [-1, 0, -1],
    errors: [[1, 2601]],
    stopped: false,
  },
  // In a transaction.
  { sql: 'insert #t values (@p1, @p2)', rowCounts: [1, 0, 1], errors: [[1, 2601]], stopped: false },
  {
    sql: 'insert #t (id) values (convert(int, @p1))',
    rowCounts: [1, 0],
    errors: [[1, 249]],
    stopped: true,
  },
];

/** Each batch in the capture: its request taken apart, and its response's tokens. */
function batches(file: string) {
  const capture = loadCapture(file);
  const { c2s, s2c } = capture.messages;
  return c2s.flatMap((request, index) => {
    if (request.type !== PacketType.NORMAL || request.payload[0] !== TokenCode.LANGUAGE) return [];
    if (request.payload[5] !== 0x05) return [];
    const parts = splitBatchRequest(request.payload, capture.byteOrder);
    const response = s2c[index] as (typeof s2c)[number];
    return [{ parts, tokens: parseTokens(response.payload, capture.byteOrder) }];
  });
}

function track(requests: readonly { rows: number; tokens: readonly Token[] }[]): BatchTracker {
  const tracker = new BatchTracker();
  let first = 0;
  for (const { rows, tokens } of requests) {
    if (tracker.stopped) break;
    tracker.startRequest(first, rows);
    for (const token of tokens) tracker.push(token);
    first += rows;
  }
  return tracker;
}

function errorsOf(tracker: BatchTracker): Errors {
  return tracker.rowErrors.map(({ row, error }) => [row, error.number]);
}

describe('BatchTracker against the captured responses', () => {
  for (const file of ['driver/execute-many-ase160.jsonl', 'driver/execute-many-ase157.jsonl']) {
    it(file, () => {
      const found = batches(file);
      expect(found.map(({ parts }) => parts.text.toString('utf8'))).toEqual(
        SCENARIOS.map(({ sql }) => sql),
      );
      for (const [i, { parts, tokens }] of found.entries()) {
        const expected = SCENARIOS[i] as Expected;
        const tracker = track([{ rows: parts.rows.length, tokens }]);
        const what = `${file} batch ${i}: ${expected.sql}`;
        expect(tracker.rowCounts, what).toEqual(expected.rowCounts);
        expect(errorsOf(tracker), what).toEqual(expected.errors);
        expect(tracker.stopped, what).toBe(expected.stopped);
      }
    });
  }
});

/** Tokens of one scripted response. */
function response(...tokens: Buffer[]): Token[] {
  return parseTokens(Buffer.concat(tokens), 'le');
}

const done = (status: number, count = 0, tranState = 2) =>
  doneBytes('le', status, count, { tranState });
const error = (number: number, status = 0) =>
  eedBytes('le', { number, severity: 16, message: `error ${number}`, status });
const aborted = () =>
  eedBytes('le', { number: 3621, severity: 10, message: 'Command has been aborted.' });

describe('BatchTracker', () => {
  it('rows over several requests: indexes go on from request to request', () => {
    const tracker = track([
      { rows: 2, tokens: response(done(MORE | COUNT, 1), done(COUNT, 1)) },
      {
        rows: 2,
        tokens: response(error(2601), done(MORE | ERROR | COUNT, 0, 3), done(COUNT, 1)),
      },
    ]);
    expect(tracker.rowCounts).toEqual([1, 1, 0, 1]);
    expect(errorsOf(tracker)).toEqual([[2, 2601]]);
    expect(tracker.stopped).toBe(false);
  });

  it('a request that stops short stops the batch: no later request is read', () => {
    const tracker = new BatchTracker();
    tracker.startRequest(0, 3);
    for (const token of response(done(MORE | COUNT, 1), error(249), done(ERROR, 0, 3))) {
      tracker.push(token);
    }
    expect(tracker.stopped).toBe(true);
    expect(tracker.rowCounts).toEqual([1, 0]);
    expect(errorsOf(tracker)).toEqual([[1, 249]]);
  });

  it('a failed row without an error message gets the last message, else a stand-in', () => {
    const tracker = track([
      {
        rows: 3,
        tokens: response(
          aborted(),
          done(MORE | ERROR | COUNT, 0, 3),
          done(MORE | ERROR | COUNT, 0, 3),
          done(COUNT, 1),
        ),
      },
    ]);
    expect(tracker.rowCounts).toEqual([0, 0, 1]);
    expect(errorsOf(tracker)).toEqual([
      [0, 3621],
      [1, 0],
    ]);
    expect(tracker.rowErrors[1]?.error.message).toMatch(/without a message/);
  });

  it('the DONE that ends an EED’s extra data ends no row; the 3621 after it is the row’s', () => {
    const tracker = track([
      {
        rows: 2,
        tokens: response(
          error(2601, EedStatus.FOLLOWS),
          done(MORE, 0, 0),
          aborted(),
          done(MORE | ERROR, 0, 3),
          done(0, 1),
        ),
      },
    ]);
    // Under nocount: no COUNT, so -1 for the row that ran.
    expect(tracker.rowCounts).toEqual([0, -1]);
    expect(errorsOf(tracker)).toEqual([[0, 2601]]);
    expect(tracker.stopped).toBe(false);
  });

  it('DONEs past the request’s rows, and an attention’s acknowledgement, end no row', () => {
    const tracker = track([
      { rows: 1, tokens: response(done(MORE | COUNT, 1), done(MORE | COUNT, 1), done(ATTN)) },
    ]);
    expect(tracker.rowCounts).toEqual([1]);
    expect(tracker.stopped).toBe(false);
  });

  it('tokens after the batch stopped are left alone', () => {
    const tracker = track([
      {
        rows: 3,
        tokens: response(error(208), done(MORE | ERROR), error(16817), done(ERROR)),
      },
    ]);
    expect(tracker.rowCounts).toEqual([]);
    expect(errorsOf(tracker)).toEqual([[undefined, 208]]);
  });
});
