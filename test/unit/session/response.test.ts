// Response assembly (docs/protocol/03 §5.4-5.7, §6.3): hand-made token
// streams in the shapes ASE sends, through ResponseBuilder.

import { describe, expect, it } from 'vitest';
import { ServerError } from '../../../src/errors.ts';
import { DoneStatus, TranState } from '../../../src/protocol/tokens/done.ts';
import { EedStatus } from '../../../src/protocol/tokens/eed.ts';
import { TokenCode } from '../../../src/protocol/tokens/index.ts';
import { ColumnStatus } from '../../../src/protocol/tokens/rowfmt.ts';
import type { RowMode } from '../../../src/result.ts';
import { ResponseBuilder } from '../../../src/session/response.ts';
import {
  doneBytes,
  eedBytes,
  parseTokens,
  type ResultColumn,
  returnStatusBytes,
  rowBytes,
  rowFmt2Bytes,
  tokenBytes,
} from '../../helpers/tokens.ts';

const { MORE, COUNT, ERROR, EVENT } = DoneStatus;

function build(tokens: readonly Buffer[], rowMode: RowMode = 'object'): ResponseBuilder {
  const builder = new ResponseBuilder(rowMode);
  for (const token of parseTokens(Buffer.concat(tokens), 'le')) builder.push(token);
  return builder;
}

/** A result set: the format, a ROW per entry of `rows`, and DONE(COUNT) with `status` too. */
function select(
  columns: ResultColumn[],
  rows: (number | string | null)[][],
  status: number = MORE,
): Buffer[] {
  return [
    rowFmt2Bytes('le', columns),
    ...rows.map((values) => rowBytes('le', columns, values)),
    doneBytes('le', status | COUNT, rows.length),
  ];
}

const A: ResultColumn[] = [{ name: 'a', type: 'int' }];
const BC: ResultColumn[] = [
  { name: 'b', type: 'varchar' },
  { name: 'c', type: 'int', nullable: true },
];

describe('ResponseBuilder', () => {
  it('collects result sets in order, with their columns and rows', () => {
    const builder = build([
      ...select(A, [[1]]),
      ...select(BC, [
        ['two', 3],
        ['x', null],
      ]),
      ...select(A, [], 0),
    ]);
    const result = builder.result();
    expect(result.resultSets.map((s) => s.columns.map((c) => [c.name, c.type]))).toEqual([
      [['a', 'int']],
      [
        ['b', 'varchar'],
        ['c', 'int'],
      ],
      [['a', 'int']],
    ]);
    expect(result.resultSets.map((s) => s.rows)).toEqual([
      [{ a: 1 }],
      [
        { b: 'two', c: 3 },
        { b: 'x', c: null },
      ],
      [],
    ]);
    expect(result.rows).toBe(result.resultSets[0]?.rows);
    expect(result.rowCounts).toEqual([1, 2, 0]);
    expect(result.messages).toEqual([]);
    expect(result).not.toHaveProperty('returnStatus');
    expect(builder.error()).toBeUndefined();
  });

  it('array mode: the values in column order', () => {
    const result = build(select(BC, [['two', 3]], 0), 'array').result();
    expect(result.rows).toEqual([['two', 3]]);
  });

  it('object mode: the later of two columns with one name wins', () => {
    const columns: ResultColumn[] = [
      { name: 'id', type: 'int' },
      { name: 'id', type: 'int' },
      { name: '', type: 'int' },
    ];
    const result = build(select(columns, [[1, 2, 3]], 0)).result();
    expect(result.rows).toEqual([{ id: 2, '': 3 }]);
    expect(build(select(columns, [[1, 2, 3]], 0), 'array').result().rows).toEqual([[1, 2, 3]]);
  });

  it('object mode: a column named __proto__ is a property, not the prototype', () => {
    const columns: ResultColumn[] = [{ name: '__proto__', type: 'int' }];
    const [row] = build(select(columns, [[5]], 0)).result().rows;
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(Object.keys(row ?? {})).toEqual(['__proto__']);
    expect(Object.getOwnPropertyDescriptor(row, '__proto__')?.value).toBe(5);
  });

  it('drops hidden columns from the columns and the rows (browse mode)', () => {
    const columns: ResultColumn[] = [
      { name: 'v', type: 'varchar' },
      { name: 'id', type: 'int', status: ColumnStatus.HIDDEN | ColumnStatus.KEY },
      { name: 'w', type: 'int' },
    ];
    const builder = build(select(columns, [['x', 7, 8]], 0));
    const [set] = builder.result().resultSets;
    expect(set?.columns.map((c) => [c.name, c.index])).toEqual([
      ['v', 0],
      ['w', 2],
    ]);
    expect(set?.rows).toEqual([{ v: 'x', w: 8 }]);
    expect(build(select(columns, [['x', 7, 8]], 0), 'array').result().rows).toEqual([['x', 8]]);
  });

  it('counts only from DONEs with DONE_COUNT, DONEINPROC included', () => {
    const result = build([
      // `set nocount on` leaves the count in the field without the bit (03 §5.5).
      ...[rowFmt2Bytes('le', A), rowBytes('le', A, [1]), doneBytes('le', MORE, 1)],
      doneBytes('le', MORE | COUNT, 4),
      doneBytes('le', MORE | COUNT | EVENT, 2, { code: TokenCode.DONEINPROC }),
      doneBytes('le', MORE, 0),
      doneBytes('le', 0, 3),
    ]).result();
    expect(result.rowCounts).toEqual([4, 2]);
    expect(result.resultSets).toHaveLength(1);
  });

  it('keeps messages in order, prints and warnings with the rest', () => {
    const builder = build([
      ...select(A, [[1]]),
      eedBytes('le', { number: 0, severity: 10, message: 'hello', sqlState: '', line: 1 }),
      doneBytes('le', MORE),
      eedBytes('le', { number: 50001, severity: 10, message: 'a warning', sqlState: '' }),
      doneBytes('le', MORE),
      // Private to the client library (03 §6.1).
      eedBytes('le', { number: 1, severity: 10, message: 'redirect', status: EedStatus.INFO }),
      ...select(A, [[2]], 0),
    ]);
    expect(builder.result().messages.map((m) => m.message)).toEqual(['hello', 'a warning']);
    expect(builder.error()).toBeUndefined();
  });

  it('takes the last RETURNSTATUS', () => {
    const result = build([
      doneBytes('le', MORE | COUNT | EVENT, 1, { code: TokenCode.DONEINPROC }),
      returnStatusBytes('le', 7),
      doneBytes('le', 0x08, 1, { code: TokenCode.DONEPROC }),
    ]).result();
    expect(result.returnStatus).toBe(7);
  });

  it('an error-severity message fails the request, with every message and the partial results', () => {
    const builder = build([
      ...select(A, [[1]]),
      eedBytes('le', { number: 0, severity: 10, message: 'before', sqlState: '' }),
      doneBytes('le', MORE),
      eedBytes('le', { number: 50000, severity: 16, message: 'boom', sqlState: '' }),
      doneBytes('le', MORE | ERROR),
      // raiserror doesn't stop the batch (03 §5.7).
      ...select(A, [[2]], 0),
    ]);
    const error = builder.error();
    expect(error).toBeInstanceOf(ServerError);
    const serverError = error as ServerError;
    expect(serverError).toMatchObject({ code: 'ESERVER', number: 50000, severity: 16 });
    expect(serverError.messages.map((m) => m.message)).toEqual(['before', 'boom']);
    expect(serverError.partial?.resultSets.map((s) => s.rows)).toEqual([[{ a: 1 }], [{ a: 2 }]]);
    expect(serverError.partial?.messages).toBe(serverError.messages);
  });

  it('a runtime error after a ROWFMT keeps the empty result set (03 §5.7)', () => {
    const builder = build([
      ...select(A, [[1]]),
      rowFmt2Bytes('le', A),
      eedBytes('le', { number: 3607, severity: 16, message: 'Divide by zero occurred.' }),
      doneBytes('le', ERROR, 0, { tranState: TranState.ABORTED }),
    ]);
    const error = builder.error() as ServerError;
    expect(error.number).toBe(3607);
    expect(error.partial?.resultSets.map((s) => s.rows)).toEqual([[{ a: 1 }], []]);
  });

  it('DONE_ERROR with informational messages only: a ServerError for the last, with everything', () => {
    const error = build([
      ...select(A, [[1]]),
      eedBytes('le', { number: 0, severity: 10, message: 'before', sqlState: '' }),
      doneBytes('le', MORE),
      eedBytes('le', { number: 3621, severity: 10, message: 'Command has been aborted.' }),
      doneBytes('le', ERROR),
    ]).error();
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ code: 'ESERVER', number: 3621, severity: 10 });
    expect(error?.messages.map((m) => m.number)).toEqual([0, 3621]);
    expect(error?.partial?.resultSets.map((s) => s.rows)).toEqual([[{ a: 1 }]]);
  });

  it('DONE_ERROR without any message: a ServerError saying so, no messages', () => {
    const error = build([...select(A, [[1]]), doneBytes('le', ERROR)]).error();
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({
      code: 'ESERVER',
      number: 0,
      message: 'the server reported an error without a message',
      messages: [],
    });
    expect(error?.partial?.rows).toEqual([{ a: 1 }]);
  });

  it("leaves an EED's extra data out of the result (03 §6.1)", () => {
    const paramFmt = tokenBytes('le', TokenCode.PARAMFMT, (w) => {
      w.u16(1).u8(0).u8(0).i32(7).u8(0x38).u8(0);
    });
    const params = tokenBytes('le', TokenCode.PARAMS, (w) => w.i32(42));
    const builder = build([
      eedBytes('le', {
        number: 2601,
        severity: 14,
        message: 'Attempt to insert duplicate key row',
        status: EedStatus.FOLLOWS,
      }),
      paramFmt,
      params,
      doneBytes('le', MORE),
      eedBytes('le', { number: 3621, severity: 10, message: 'Command has been aborted.' }),
      doneBytes('le', ERROR | COUNT, 0),
    ]);
    const result = builder.result();
    expect(result.resultSets).toEqual([]);
    expect(result.rowCounts).toEqual([0]);
    expect(result.messages.map((m) => m.number)).toEqual([2601, 3621]);
    expect((builder.error() as ServerError).number).toBe(2601);
  });
});
