// Response assembly (docs/protocol/03 §3.3, §5.4-5.7, §6.3): hand-made
// token streams in the shapes ASE sends, through a ResponseReader into a
// ResultCollector, as collect() composes them.

import { describe, expect, it } from 'vitest';
import { ServerError } from '../../../src/errors.ts';
import { AltOperator } from '../../../src/protocol/tokens/altfmt.ts';
import type { Token } from '../../../src/protocol/tokens/decoders.ts';
import { DoneStatus, TranState } from '../../../src/protocol/tokens/done.ts';
import { EedStatus } from '../../../src/protocol/tokens/eed.ts';
import { TokenCode } from '../../../src/protocol/tokens/index.ts';
import { ColumnStatus } from '../../../src/protocol/tokens/rowfmt.ts';
import type { QueryResult, RowMode } from '../../../src/result.ts';
import {
  type OutputParam,
  ResponseReader,
  ResultCollector,
} from '../../../src/session/response.ts';
import { DataType } from '../../../src/types/datatypes.ts';
import {
  doneBytes,
  eedBytes,
  outputParamsBytes,
  parseTokens,
  type ResultColumn,
  returnStatusBytes,
  returnValueBytes,
  rowBytes,
  rowFmt2Bytes,
  text8,
  tokenBytes,
} from '../../helpers/tokens.ts';

const { MORE, COUNT, ERROR, EVENT } = DoneStatus;

/** A reader into a collector, as `ExecutionStream.collect()` composes them. */
class ResponseBuilder {
  private readonly reader: ResponseReader;
  private readonly collector = new ResultCollector();

  constructor(rowMode: RowMode) {
    this.reader = new ResponseReader(rowMode, this.collector);
  }

  push(token: Token): void {
    this.reader.push(token);
  }

  get outputParams(): readonly OutputParam[] {
    return this.reader.outputParams;
  }

  result<R>(): QueryResult<R> {
    return this.collector.result<R>(this.reader.messages);
  }

  error(partial: QueryResult<unknown> = this.result()): ServerError | undefined {
    return this.reader.error(partial);
  }
}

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

  describe('COMPUTE rows (03 §5.3)', () => {
    // `select g, v from t order by g compute sum(g) by g compute count(v)`,
    // as ASE sends it: both formats after the row format, each compute row
    // after the rows it sums up, one DONE counting every row.
    const GV: ResultColumn[] = [
      { name: 'g', type: 'int' },
      { name: 'v', type: 'varchar' },
    ];
    const altName = (id: number, ...names: string[]) =>
      tokenBytes('le', TokenCode.ALTNAME, (w) => {
        w.u16(id);
        for (const name of names) text8(w, name);
      });
    // sum(g) by g: INTN(4) with g's usertype 7 (int). count(v): INT4 with v's usertype 2.
    const sumByG = tokenBytes('le', TokenCode.ALTFMT, (w) => {
      w.u16(1).u8(1);
      w.u8(AltOperator.SUM).u8(1).i32(7).u8(DataType.INTN).u8(4).u8(0);
      w.u8(1).u8(1);
    });
    const countV = tokenBytes('le', TokenCode.ALTFMT, (w) => {
      w.u16(2).u8(1);
      w.u8(AltOperator.COUNT).u8(2).i32(2).u8(DataType.INT4).u8(0);
      w.u8(0);
    });
    const sum = (value: number) =>
      tokenBytes('le', TokenCode.ALTROW, (w) => w.u16(1).u8(4).i32(value));
    const count = (value: number) => tokenBytes('le', TokenCode.ALTROW, (w) => w.u16(2).i32(value));
    const response = (names: [string, string] = ['', '']) => [
      rowFmt2Bytes('le', GV),
      altName(1, names[0]),
      altName(2, names[1]),
      sumByG,
      countV,
      rowBytes('le', GV, [1, 'a']),
      rowBytes('le', GV, [1, 'b']),
      sum(2),
      rowBytes('le', GV, [2, 'c']),
      sum(2),
      count(3),
      doneBytes('le', COUNT, 6),
    ];

    it('splits the rows at each compute row, which is a result set of its own', () => {
      const result = build(response()).result();
      expect(result.resultSets.map((s) => [s.compute, s.rows])).toEqual([
        [
          undefined,
          [
            { g: 1, v: 'a' },
            { g: 1, v: 'b' },
          ],
        ],
        [{ id: 1, by: ['g'] }, [{ 'sum(g)': 2 }]],
        [undefined, [{ g: 2, v: 'c' }]],
        [{ id: 1, by: ['g'] }, [{ 'sum(g)': 2 }]],
        [{ id: 2, by: [] }, [{ 'count(v)': 3 }]],
      ]);
      expect(result.resultSets[0]).not.toHaveProperty('compute');
      // `rows` keeps every row of the select, its groups together.
      expect(result.rows).toEqual([
        { g: 1, v: 'a' },
        { g: 1, v: 'b' },
        { g: 2, v: 'c' },
      ]);
      expect(result.rowCounts).toEqual([6]);
    });

    it("describes the compute columns: named as written, typed by the aggregate's datatype", () => {
      const [, sumSet, , , countSet] = build(response()).result().resultSets;
      expect(sumSet?.columns).toEqual([
        {
          index: 0,
          name: 'sum(g)',
          type: 'int',
          wireType: DataType.INTN,
          userType: 7,
          length: 4,
          nullable: true,
          identity: false,
          updatable: false,
          hidden: false,
          aggregate: 'sum',
        },
      ]);
      // The usertype is v's (varchar), the value a count.
      expect(countSet?.columns.map((c) => [c.name, c.type, c.nullable, c.aggregate])).toEqual([
        ['count(v)', 'int', false, 'count'],
      ]);
    });

    it('rows: only the first select, not one after a compute without by', () => {
      const plain = [
        rowFmt2Bytes('le', GV),
        sumByG,
        rowBytes('le', GV, [1, 'a']),
        sum(1),
        doneBytes('le', MORE | COUNT, 2),
      ];
      const result = build([...plain, ...select(GV, [[5, 'z']], 0)]).result();
      expect(result.rows).toEqual([{ g: 1, v: 'a' }]);
      expect(result.resultSets.map((s) => s.rows.length)).toEqual([1, 1, 1]);
    });

    it('names an unnamed operand by its position', () => {
      const unnamed: ResultColumn[] = [
        { name: 'g', type: 'int' },
        { name: '', type: 'varchar' },
      ];
      const result = build([
        rowFmt2Bytes('le', unnamed),
        countV,
        rowBytes('le', unnamed, [1, 'a']),
        count(1),
        doneBytes('le', COUNT, 2),
      ]).result();
      expect(result.resultSets[1]?.rows).toEqual([{ 'count(column 2)': 1 }]);
    });

    it('takes a name the server sends in ALTNAME', () => {
      const [, sumSet] = build(response(['total', ''])).result().resultSets;
      expect(sumSet?.rows).toEqual([{ total: 2 }]);
    });

    it('array mode: the values in operator order', () => {
      const result = build(response(), 'array').result();
      expect(result.resultSets.map((s) => s.rows)).toEqual([
        [
          [1, 'a'],
          [1, 'b'],
        ],
        [[2]],
        [[2, 'c']],
        [[2]],
        [[3]],
      ]);
    });

    it('names a by column that the server hid (browse mode) all the same', () => {
      const columns: ResultColumn[] = [
        { name: 'v', type: 'varchar' },
        { name: 'id', type: 'int', status: ColumnStatus.HIDDEN | ColumnStatus.KEY },
      ];
      const byId = tokenBytes('le', TokenCode.ALTFMT, (w) => {
        w.u16(1).u8(1);
        w.u8(AltOperator.COUNT).u8(1).i32(2).u8(DataType.INT4).u8(0);
        w.u8(1).u8(2);
      });
      const result = build([
        rowFmt2Bytes('le', columns),
        byId,
        rowBytes('le', columns, ['x', 7]),
        tokenBytes('le', TokenCode.ALTROW, (w) => w.u16(1).i32(1)),
        doneBytes('le', COUNT, 2),
      ]).result();
      expect(result.resultSets.map((s) => [s.compute, s.rows])).toEqual([
        [undefined, [{ v: 'x' }]],
        [{ id: 1, by: ['id'] }, [{ 'count(v)': 1 }]],
      ]);
    });

    it('a later select starts afresh: its rows are not split by the earlier compute', () => {
      const result = build([
        ...response().slice(0, -1),
        doneBytes('le', MORE | COUNT, 6),
        ...select(A, [[9]], 0),
      ]).result();
      expect(result.resultSets.at(-1)).toEqual({ columns: expect.any(Array), rows: [{ a: 9 }] });
      expect(result.rows).toHaveLength(3);
      expect(result.resultSets).toHaveLength(6);
    });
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

  describe('output parameters (03 §3.3)', () => {
    const inProc = (status = 0) =>
      doneBytes('le', MORE | COUNT | EVENT | status, 1, { code: TokenCode.DONEINPROC });

    it('takes PARAMFMT2 and PARAMS after RETURNSTATUS, in their order, NULLs too', () => {
      const builder = build([
        inProc(),
        ...select(A, [[5]], MORE | EVENT).slice(0, 2),
        inProc(),
        returnStatusBytes('le', 7),
        ...outputParamsBytes('le', [
          { name: '@b', type: 'varchar', value: 'out5' },
          { name: '@c', type: 'int', value: null },
        ]),
        doneBytes('le', 0, 1),
      ]);
      expect(builder.outputParams).toEqual([
        { name: '@b', value: 'out5' },
        { name: '@c', value: null },
      ]);
      const result = builder.result();
      expect(result).toMatchObject({ returnStatus: 7, rows: [{ a: 5 }], rowCounts: [1, 1] });
      expect(result).not.toHaveProperty('outputParams');
    });

    it('takes PARAMFMT (narrow) and positional names alike', () => {
      const builder = build([
        returnStatusBytes('le', 0),
        ...outputParamsBytes('le', [{ name: '', type: 'int', value: 4 }], false),
        doneBytes('le'),
      ]);
      expect(builder.outputParams).toEqual([{ name: '', value: 4 }]);
    });

    it('takes RETURNVALUE tokens, one per parameter, without WIDETABLE', () => {
      const builder = build([
        returnStatusBytes('le', 42),
        returnValueBytes('le', { name: '@b', type: 'varchar', value: 'out5' }),
        returnValueBytes('le', { name: '@c', type: 'int', value: 101 }),
        doneBytes('le', 0, 1),
      ]);
      expect(builder.outputParams).toEqual([
        { name: '@b', value: 'out5' },
        { name: '@c', value: 101 },
      ]);
    });

    it("leaves an EED's extra data out of them, inside a procedure too (LIVE: dup key, then the outputs)", () => {
      const paramFmt = tokenBytes('le', TokenCode.PARAMFMT, (w) => {
        w.u16(1).u8(5).bytes(Buffer.from('table')).u8(0).i32(2).u8(0x27).u8(4).u8(0);
      });
      const params = tokenBytes('le', TokenCode.PARAMS, (w) => w.u8(4).bytes(Buffer.from('tdup')));
      const builder = build([
        inProc(),
        eedBytes('le', {
          number: 2601,
          severity: 16,
          message: 'Attempt to insert duplicate key row',
          status: EedStatus.FOLLOWS,
          procedure: 'pdup',
          line: 1,
        }),
        paramFmt,
        params,
        doneBytes('le', MORE),
        eedBytes('le', { number: 3621, severity: 10, message: 'Command has been aborted.' }),
        inProc(ERROR),
        inProc(),
        returnStatusBytes('le', 5),
        ...outputParamsBytes('le', [{ name: '@o', type: 'varchar', value: 'after' }]),
        doneBytes('le', 0, 1),
      ]);
      expect(builder.outputParams).toEqual([{ name: '@o', value: 'after' }]);
      expect(builder.result().returnStatus).toBe(5);
      expect(builder.error()).toMatchObject({ number: 2601, procedure: 'pdup', line: 1 });
    });

    it('an EED with extra data and no outputs after it gives none', () => {
      const paramFmt = tokenBytes('le', TokenCode.PARAMFMT, (w) => {
        w.u16(1).u8(0).u8(0).i32(7).u8(0x38).u8(0);
      });
      const builder = build([
        returnStatusBytes('le', 0),
        eedBytes('le', { number: 2601, severity: 16, message: 'dup', status: EedStatus.FOLLOWS }),
        paramFmt,
        tokenBytes('le', TokenCode.PARAMS, (w) => w.i32(42)),
        doneBytes('le', ERROR),
      ]);
      expect(builder.outputParams).toEqual([]);
    });

    it('keeps those after the error that a conversion back to the caller raised (LIVE: 241)', () => {
      const builder = build([
        returnStatusBytes('le', 0),
        eedBytes('le', { number: 241, severity: 16, message: 'Scale error', procedure: 'pn' }),
        ...outputParamsBytes('le', [
          { name: '@n', type: 'int', value: null },
          { name: '@ch', type: 'varchar', value: 'abc' },
        ]),
        doneBytes('le', ERROR, 1),
      ]);
      expect(builder.outputParams).toEqual([
        { name: '@n', value: null },
        { name: '@ch', value: 'abc' },
      ]);
      const partial = { ...builder.result(), outputParams: { ch: 'abc' } };
      expect(builder.error(partial)?.partial).toBe(partial);
    });

    it("are the last procedure's: a later RETURNSTATUS starts over", () => {
      const builder = build([
        returnStatusBytes('le', 1),
        ...outputParamsBytes('le', [{ name: '', type: 'int', value: 1 }]),
        doneBytes('le', MORE | 0x08, 1, { code: TokenCode.DONEPROC }),
        returnStatusBytes('le', 2),
        doneBytes('le', 0x08, 1, { code: TokenCode.DONEPROC }),
      ]);
      expect(builder.outputParams).toEqual([]);
      expect(builder.result().returnStatus).toBe(2);
    });
  });
});
