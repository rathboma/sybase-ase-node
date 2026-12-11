// Reading the responses to a batch (executeMany(), docs/protocol/03 §2.3,
// src/session/batch.ts): which DONE ends which row, each row's count and
// errors, and when the server stopped. Against the responses ASE 16.0 and
// 15.7 sent the driver (test/fixtures/captures/driver/execute-many-*), read
// at every chunk boundary, and against scripted token sequences for what
// the captures can't show (several requests, an excess DONE, a cancel).

import { describe, expect, it } from 'vitest';
import { AseError } from '../../../src/errors.ts';
import { RequestCapability } from '../../../src/protocol/capabilities.ts';
import { PacketType } from '../../../src/protocol/packet.ts';
import type { Token } from '../../../src/protocol/tokens/decoders.ts';
import { DoneStatus } from '../../../src/protocol/tokens/done.ts';
import { EedStatus } from '../../../src/protocol/tokens/eed.ts';
import { TokenCode } from '../../../src/protocol/tokens/index.ts';
import { type ParamFormat, ParamStatus } from '../../../src/protocol/tokens/paramfmt.ts';
import {
  type BatchHost,
  BatchTracker,
  executeBatch,
  packBatch,
} from '../../../src/session/batch.ts';
import type { RequestEncoder } from '../../../src/session/encode.ts';
import type { ExecutionStream } from '../../../src/session/execution.ts';
import type { RequestStreamer } from '../../../src/session/turn.ts';
import { DataType } from '../../../src/types/datatypes.ts';
import type { EncodedRows } from '../../../src/types/param-batch.ts';
import { DEFAULT_TYPE_MAPPING } from '../../../src/types/type-options.ts';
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
  // One DONE(ERROR), as an abort in the first row gives: told apart by the error.
  { sql: 'insert #t (id) valuesx (@p1)', rowCounts: [], errors: [[undefined, 102]], stopped: true },
  { sql: 'select @p1', rowCounts: [], errors: [[undefined, 16816]], stopped: true },
  { sql: 'update #t set v = @p1 where id >= @p2', rowCounts: [6, 0], errors: [], stopped: false },
  // A trigger's raiserror: an error in row 1, which ran (DONEINPROC tokens inside rows).
  {
    sql: 'insert batch_trig values (@p1)',
    rowCounts: [1, 1, 1],
    errors: [[1, 20001]],
    stopped: false,
  },
  // A trigger's rollback transaction stops the batch in row 1, without an
  // error from the server: the row is undone, and reported failed.
  { sql: 'insert batch_trig values (@p1)', rowCounts: [1, 0], errors: [[1, 0]], stopped: true },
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
/** The count a scripted DONE carries, -1 without COUNT. */
const rowCountOf = (bytes: Buffer): number => {
  const [token] = response(bytes);
  return token?.type === 'DONE' && (token.status & COUNT) !== 0 ? token.count : -1;
};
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

  it('a row the server aborted with only messages of severity 10 (3624, then 3621) failed', () => {
    const truncated = eedBytes('le', { number: 3624, severity: 10, message: 'Truncation error' });
    for (const [first, last] of [
      [done(MORE | COUNT, 0), done(COUNT, 1)],
      // Under nocount: -1 for the row that ran, 0 for the one that didn't.
      [done(MORE), done(0)],
    ]) {
      const tracker = track([
        { rows: 2, tokens: response(truncated, aborted(), first as Buffer, last as Buffer) },
      ]);
      expect(tracker.rowCounts).toEqual([0, rowCountOf(last as Buffer)]);
      expect(errorsOf(tracker)).toEqual([[0, 3624]]);
      expect(tracker.stopped).toBe(false);
    }
  });

  it("a request's last row can stop the batch: an aborting error, an error in a trigger, a rollback", () => {
    const inproc = (tranState: number) =>
      doneBytes('le', MORE | 0x40, 0, { tranState, code: TokenCode.DONEINPROC });
    const cases: [Buffer[], Errors][] = [
      // A conversion error: no 3621, no count.
      [[error(249), done(ERROR, 0, 3)], [[1, 249]]],
      // A duplicate key in a trigger's insert: the final DONE has no count.
      [[inproc(1), error(2601), aborted(), inproc(4), done(0, 0, 3)], [[1, 2601]]],
      // The trigger's rollback transaction: no message at all.
      [[inproc(1), inproc(3), done(0, 0, 3)], [[1, 0]]],
    ];
    for (const [tokens, errors] of cases) {
      const tracker = track([{ rows: 2, tokens: response(done(MORE | COUNT, 1), ...tokens) }]);
      expect(tracker.rowCounts).toEqual([1, 0]);
      expect(errorsOf(tracker)).toEqual(errors);
      expect(tracker.stopped).toBe(true);
    }
    // A DONE still in the aborted state of the request before, with no
    // trigger rolling back in the row, is a row that ran.
    const after = track([{ rows: 1, tokens: response(done(COUNT, 1, 3)) }]);
    expect(after.rowCounts).toEqual([1]);
    expect(after.stopped).toBe(false);
    // So is a trigger's raiserror: its row ran and counted.
    const raised = track([
      { rows: 1, tokens: response(inproc(1), error(20001), inproc(1), done(COUNT, 1)) },
    ]);
    expect(raised.rowCounts).toEqual([1]);
    expect(errorsOf(raised)).toEqual([[0, 20001]]);
    expect(raised.stopped).toBe(false);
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

describe('packBatch (D47, 03 §2.4)', () => {
  const options = {
    byteOrder: 'le' as const,
    encodeText: (s: string) => Buffer.from(s),
    allowWide: false,
  };
  const text = Buffer.from('insert t values (?)');
  const encoded = (sizes: number[]): EncodedRows => ({
    formats: [],
    rows: sizes.map((n) => Buffer.alloc(n)),
    nullNumeric: sizes.map(() => []),
  });

  it('fills each request up to the room, and says where each starts', () => {
    expect(packBatch(text, encoded([]), options, 1000)).toEqual({ payloads: [], starts: [0] });
    const { payloads, starts } = packBatch(text, encoded([100, 100, 100, 100, 100]), options, 250);
    expect(starts).toEqual([0, 2, 4, 5]);
    expect(payloads).toHaveLength(3);
    expect(payloads.every((p) => p.length <= 250)).toBe(true);
  });

  it('gives a row bigger than the room a request of its own', () => {
    const { payloads, starts } = packBatch(text, encoded([10, 5000, 10]), options, 1000);
    expect(starts).toEqual([0, 1, 2, 3]);
    expect(payloads[1]?.length).toBeGreaterThan(1000);
  });

  it('on 16.0, describes NULL numerics leading a request as INTN, for the run of rows NULL there (ASE 16.0 crash)', () => {
    const numeric: ParamFormat = {
      name: '@p1',
      status: ParamStatus.NULL_ALLOWED,
      userType: 0,
      dataType: DataType.NUMN,
      length: 6,
      precision: 10,
      scale: 2,
      locale: '',
    };
    const rows: EncodedRows = {
      formats: [numeric],
      // NULL, 1.50, NULL, NULL, 1.50: each value a length byte and the data.
      rows: [[0], [3, 0, 0, 150], [0], [0], [3, 0, 0, 150]].map((r) => Buffer.from(r)),
      nullNumeric: [[0], [], [0], [0], []],
    };
    const formatOf = (payload: Buffer | undefined) =>
      splitBatchRequest(payload as Buffer, 'le').formats[0];
    // A later row of a request may have one.
    const wide = packBatch(text, rows, options, 1000, false);
    expect(wide.starts).toEqual([0, 1, 5]);
    expect(formatOf(wide.payloads[0])).toMatchObject({
      dataType: DataType.INTN,
      length: 4,
      status: ParamStatus.NULL_ALLOWED,
    });
    expect(formatOf(wide.payloads[1])).toMatchObject({ dataType: DataType.NUMN, precision: 10 });
    // One row to a request: each NULL row goes as INTN.
    const narrow = packBatch(text, rows, options, 1, false);
    expect(narrow.starts).toEqual([0, 1, 2, 3, 4, 5]);
    expect(narrow.payloads.map((p) => formatOf(p)?.dataType)).toEqual([
      DataType.INTN,
      DataType.NUMN,
      DataType.INTN,
      DataType.INTN,
      DataType.NUMN,
    ]);
    // A run of rows NULL there goes in one request.
    const run: EncodedRows = {
      formats: [numeric],
      rows: [[0], [0], [3, 0, 0, 150], [0]].map((r) => Buffer.from(r)),
      nullNumeric: [[0], [0], [], [0]],
    };
    const grouped = packBatch(text, run, options, 1000, false);
    expect(grouped.starts).toEqual([0, 2, 4]);
    expect(grouped.payloads.map((p) => formatOf(p)?.dataType)).toEqual([
      DataType.INTN,
      DataType.NUMN,
    ]);
    // Elsewhere (15.7) nothing changes.
    expect(packBatch(text, run, options, 1000).starts).toEqual([0, 4]);
  });
});

describe('executeBatch', () => {
  /** A host whose one request fails with `outcome`, its messages built first when `build`. */
  const hostFailing = (granted: readonly number[], outcome: unknown, build = true): BatchHost => ({
    config: { types: DEFAULT_TYPE_MAPPING },
    stream: ((encode: () => unknown) => {
      let failure = outcome;
      try {
        if (build) encode();
      } catch (error) {
        failure = error;
      }
      return { collect: () => Promise.reject(failure) } as unknown as ExecutionStream<never>;
    }) as unknown as RequestStreamer,
    encoder: { grants: (bit: number) => granted.includes(bit) } as unknown as RequestEncoder,
    packetRoom: () => 2040,
    serverVersion: () => '16.0.3.2',
  });
  const request = { sql: 'insert t values (?)', rows: [[{ name: '', value: 1 }]] };

  it('refuses a server that did not grant batched parameters, before encoding', async () => {
    const host = hostFailing([], new Error('not reached'));
    await expect(executeBatch(host, request)).rejects.toMatchObject({
      code: 'EPARAM',
      message: expect.stringContaining('REQ_LANG_BATCH'),
    });
  });

  it('gives a batch cut short a new error, the rows run so far as partial', async () => {
    const reason = new AseError('ECANCEL', 'cancelled', { cause: 'signal' });
    const host = hostFailing([RequestCapability.REQ_LANG_BATCH], reason, false);
    const failure = await executeBatch(host, request).catch((error: unknown) => error);
    expect(failure).not.toBe(reason);
    expect(failure).toMatchObject({
      code: 'ECANCEL',
      cause: 'signal',
      partial: { rowsRun: 0, rowCounts: [], rowErrors: [] },
    });
    expect(reason.partial).toBeUndefined();

    const bare = new AseError('ECLOSED', 'destroyed');
    const closed = hostFailing([RequestCapability.REQ_LANG_BATCH], bare, false);
    await expect(executeBatch(closed, request)).rejects.toMatchObject({ cause: bare });
  });
});
