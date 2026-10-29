// The result-set token decoders on hand-made tokens, in both byte orders
// and at every chunk boundary: row formats, ROW framing for every value
// layout, ORDERBY, browse mode and COMPUTE (docs/protocol/03 §5,
// 02 §2.1-2.2, §3.12-3.14). result-captures.test.ts checks the same
// decoders on real data.

import { describe, expect, it } from 'vitest';
import { AseError } from '../../../../src/errors.ts';
import type { ByteOrder } from '../../../../src/protocol/bytes/byte-reader.ts';
import type { ByteWriter } from '../../../../src/protocol/bytes/byte-writer.ts';
import { AltOperator } from '../../../../src/protocol/tokens/altfmt.ts';
import { ColInfoStatus } from '../../../../src/protocol/tokens/browse.ts';
import { TokenCode } from '../../../../src/protocol/tokens/index.ts';
import { ColumnStatus } from '../../../../src/protocol/tokens/rowfmt.ts';
import { DataType } from '../../../../src/types/datatypes.ts';
import { parseTokens, text8, text16, tokenBytes } from '../../../helpers/tokens.ts';

const ORDERS: readonly ByteOrder[] = ['le', 'be'];

interface Column {
  name?: string;
  status?: number;
  userType?: number;
  dataType: number;
  info?: (w: ByteWriter) => void;
}

/** A ROWFMT column: name, `u8` status, usertype, datatype, type info, locale. */
function narrowColumn(w: ByteWriter, c: Column): void {
  text8(w, c.name ?? '').u8(c.status ?? 0);
  w.i32(c.userType ?? 0).u8(c.dataType);
  c.info?.(w);
  text8(w, '');
}

interface WideColumn extends Column {
  catalog?: string;
  schema?: string;
  table?: string;
  column?: string;
}

/** A ROWFMT2 column: label, catalog, schema, table, column, `u32` status, then as ROWFMT. */
function wideColumn(w: ByteWriter, c: WideColumn): void {
  for (const name of [c.name, c.catalog, c.schema, c.table, c.column]) text8(w, name ?? '');
  w.u32(c.status ?? 0)
    .i32(c.userType ?? 0)
    .u8(c.dataType);
  c.info?.(w);
  text8(w, '');
}

function expectProtocolError(fn: () => unknown, message: RegExp): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(AseError);
  expect((thrown as AseError).code).toBe('EPROTOCOL');
  expect((thrown as AseError).message).toMatch(message);
}

describe.each(ORDERS)('result-set token decoders (%s)', (order) => {
  const token = (code: number, body?: (w: ByteWriter) => void) => tokenBytes(order, code, body);
  const parse = (...tokens: Buffer[]) => parseTokens(Buffer.concat(tokens), order);
  const rowFmt = (...columns: Column[]) =>
    token(TokenCode.ROWFMT, (w) => {
      w.u16(columns.length);
      for (const c of columns) narrowColumn(w, c);
    });
  const row = (body: (w: ByteWriter) => void) => token(TokenCode.ROW, body);

  it('decodes ROWFMT, with its one name and a u8 status', () => {
    const fmt = rowFmt(
      { name: 'id', status: ColumnStatus.IDENTITY, userType: 7, dataType: DataType.INT4 },
      {
        name: 'v',
        status: ColumnStatus.NULL_ALLOWED | ColumnStatus.UPDATABLE,
        userType: 2,
        dataType: DataType.VARCHAR,
        info: (i) => i.u8(30),
      },
      {
        name: 'n',
        userType: 10,
        dataType: DataType.NUMN,
        info: (i) => i.u8(6).u8(10).u8(2),
      },
    );
    expect(parse(fmt)).toEqual([
      {
        type: 'ROWFMT',
        columns: [
          { label: 'id', status: 0x40, userType: 7, dataType: DataType.INT4, locale: '' },
          {
            label: 'v',
            status: 0x30,
            userType: 2,
            dataType: DataType.VARCHAR,
            length: 30,
            locale: '',
          },
          {
            label: 'n',
            status: 0,
            userType: 10,
            dataType: DataType.NUMN,
            length: 6,
            precision: 10,
            scale: 2,
            locale: '',
          },
        ],
      },
    ]);
  });

  it('decodes ROWFMT2, with label, catalog, schema, table, column and a u32 status', () => {
    const fmt = token(TokenCode.ROWFMT2, (w) => {
      w.u16(2);
      wideColumn(w, {
        catalog: 'master',
        schema: 'dbo',
        table: 'sysdatabases',
        column: 'name',
        status: 0x10,
        userType: 18,
        dataType: DataType.LONGCHAR,
        info: (i) => i.u32(60),
      });
      wideColumn(w, { name: 'one', column: 'one', status: 0x10, userType: 7, dataType: 0x38 });
    });
    expect(parse(fmt)).toEqual([
      {
        type: 'ROWFMT2',
        columns: [
          {
            label: '',
            catalog: 'master',
            schema: 'dbo',
            table: 'sysdatabases',
            column: 'name',
            status: 0x10,
            userType: 18,
            dataType: DataType.LONGCHAR,
            length: 60,
            locale: '',
          },
          {
            label: 'one',
            catalog: '',
            schema: '',
            table: '',
            column: 'one',
            status: 0x10,
            userType: 7,
            dataType: DataType.INT4,
            locale: '',
          },
        ],
      },
    ]);
  });

  it('frames every fixed-length datatype by its size', () => {
    const fixed: [number, number][] = [
      [DataType.INT1, 1],
      [DataType.SINT1, 1],
      [DataType.BIT, 1],
      [DataType.INT2, 2],
      [DataType.UINT2, 2],
      [DataType.UINT4, 4],
      [DataType.FLT4, 4],
      [DataType.SHORTMONEY, 4],
      [DataType.SHORTDATE, 4],
      [DataType.DATE, 4],
      [DataType.TIME, 4],
      [DataType.INT8, 8],
      [DataType.UINT8, 8],
      [DataType.FLT8, 8],
      [DataType.MONEY, 8],
      [DataType.DATETIME, 8],
      [DataType.INTERVAL, 8],
    ];
    // A trailing INT4 checks that every value before it took its size.
    const fmt = rowFmt(...fixed.map(([dataType]) => ({ dataType })), { dataType: DataType.INT4 });
    const data = fixed.map(([, size], i) => Buffer.alloc(size, i + 1));
    const values = row((w) => {
      for (const d of data) w.bytes(d);
      w.i32(-7);
    });
    // The datatypes without a decoder yet (M4.1) give their bytes as sent.
    const undecoded = new Set<number>([
      DataType.SINT1,
      DataType.UINT2,
      DataType.UINT4,
      DataType.DATE,
      DataType.TIME,
      DataType.UINT8,
      DataType.INTERVAL,
    ]);
    const expected = fixed.map(([dataType], i) =>
      undecoded.has(dataType) ? data[i] : expect.anything(),
    );
    expect(parse(fmt, values)[1]).toEqual({ type: 'ROW', values: [...expected, -7] });
  });

  it('frames the u8-length layouts, with length 0 as NULL', () => {
    const fmt = rowFmt(
      { dataType: DataType.VARCHAR, info: (i) => i.u8(10) },
      { dataType: DataType.VARCHAR, info: (i) => i.u8(10) },
      { dataType: DataType.NUMN, info: (i) => i.u8(3).u8(4).u8(1) },
      { dataType: DataType.BIGDATETIMEN, info: (i) => i.u8(8).u8(6) },
      { dataType: DataType.INTN, info: (i) => i.u8(2) },
      { dataType: DataType.FLTN, info: (i) => i.u8(8) },
    );
    const rows = parse(
      fmt,
      row((w) => {
        text8(w, 'abc');
        w.u8(0);
        w.u8(3).bytes(Buffer.from([0, 0x01, 0x00]));
        w.u8(8).bytes(Buffer.alloc(8, 7));
        w.u8(2).i16(-3);
        w.u8(0);
      }),
    );
    expect(rows[1]).toEqual({
      type: 'ROW',
      // numeric(4,1): sign 0, big-endian magnitude 256 at scale 1.
      values: ['abc', null, '25.6', Buffer.alloc(8, 7), -3, null],
    });
  });

  it('frames the u32-length layouts, with length 0 as NULL', () => {
    const fmt = rowFmt(
      { dataType: DataType.LONGCHAR, info: (i) => i.u32(600) },
      { dataType: DataType.LONGCHAR, info: (i) => i.u32(600) },
      { userType: 35, dataType: DataType.LONGBINARY, info: (i) => i.u32(2) },
    );
    const long = Buffer.alloc(300, 0x61);
    const rows = parse(
      fmt,
      row((w) =>
        w.u32(long.length).bytes(long).u32(0).u32(4).bytes(Buffer.from('3dd8a9dc', 'hex')),
      ),
    );
    // The format length of a unichar is no limit on its value's (02 §0.9).
    expect(rows[1]).toEqual({
      type: 'ROW',
      values: ['a'.repeat(300), null, Buffer.from('3dd8a9dc', 'hex')],
    });
  });

  it('frames text-pointer values: pointer, timestamp, u32 length; pointer length 0 is NULL', () => {
    const textFmt = (dataType: number) => ({
      dataType,
      info: (i: ByteWriter) => text16(i.u32(32768), '#tt'),
    });
    const fmt = rowFmt(textFmt(DataType.TEXT), textFmt(DataType.IMAGE), textFmt(DataType.UNITEXT));
    const rows = parse(
      fmt,
      row((w) => {
        w.u8(16).bytes(Buffer.alloc(16, 0xa2)).bytes(Buffer.alloc(8, 0x51));
        w.u32(5).bytes(Buffer.from('hello'));
        w.u8(0);
        w.u8(16).bytes(Buffer.alloc(24, 0xff)).u32(2).bytes(Buffer.from('a\0'));
      }),
    );
    expect(rows[0]).toMatchObject({ columns: [{ tableName: '#tt', length: 32768 }, {}, {}] });
    expect(rows[1]).toEqual({
      type: 'ROW',
      values: [Buffer.from('hello'), null, Buffer.from('a\0')],
    });
  });

  it('frames BLOB values: chunks until one without the high bit, no chunks as NULL', () => {
    const fmt = rowFmt(
      { dataType: DataType.BLOB, info: (i) => text16(i.u8(4), '') },
      { dataType: DataType.BLOB, info: (i) => text16(i.u8(1), 'java.lang.String') },
      { dataType: DataType.BLOB, info: (i) => text16(i.u8(3), '') },
    );
    const rows = parse(
      fmt,
      row((w) => {
        // Serialization, sub-class id, chunks.
        w.u8(0).u16(0);
        w.u32(0x8000_0002).bytes(Buffer.from([1, 2]));
        w.u32(0x8000_0000);
        w.u32(1).bytes(Buffer.from([3]));
        text16(w.u8(1), 'x');
        w.u32(0);
        w.u8(0).u16(0).u32(0x8000_0001).bytes(Buffer.from('z')).u32(0);
      }),
    );
    expect(rows[0]).toMatchObject({
      columns: [{ blobType: 4, classId: '' }, { blobType: 1, classId: 'java.lang.String' }, {}],
    });
    expect(rows[1]).toEqual({
      type: 'ROW',
      values: [Buffer.from([1, 2, 3]), null, Buffer.from('z')],
    });
  });

  it('frames LOB locators and gives the locator (02 §3.14)', () => {
    const fmt = rowFmt({ dataType: DataType.BLOB, info: (i) => i.u8(6).u16(0) });
    const locator = Buffer.from('288c568a010000000100000004010080', 'hex');
    const rows = parse(
      fmt,
      row((w) => {
        w.u8(0).u16(0).i64(7n).u16(locator.length).bytes(locator).u32(0);
      }),
    );
    expect(rows[1]).toEqual({ type: 'ROW', values: [locator] });
  });

  it('reads the column-status byte when the column asks for one (02 §2.5)', () => {
    const fmt = rowFmt(
      { status: ColumnStatus.COLUMN_STATUS, dataType: DataType.INT4 },
      { status: ColumnStatus.COLUMN_STATUS, dataType: DataType.INTN, info: (i) => i.u8(4) },
    );
    // Status 0x01: NULL, and nothing follows, not even a length.
    expect(
      parse(
        fmt,
        row((w) => w.u8(0x01).u8(0).u8(4).i32(9)),
      )[1],
    ).toEqual({
      type: 'ROW',
      values: [null, 9],
    });
  });

  it('reads every ROW and KEY with the latest row format', () => {
    const tokens = parse(
      rowFmt({ dataType: DataType.INT4 }),
      row((w) => w.i32(1)),
      row((w) => w.i32(2)),
      token(TokenCode.KEY, (w) => w.i32(3)),
      rowFmt({ dataType: DataType.INTN, info: (i) => i.u8(1) }, { dataType: DataType.INT4 }),
      row((w) => w.u8(1).u8(200).i32(-1)),
    );
    expect(tokens.filter((t) => t.type !== 'ROWFMT')).toEqual([
      { type: 'ROW', values: [1] },
      { type: 'ROW', values: [2] },
      { type: 'KEY', values: [3] },
      { type: 'ROW', values: [200, -1] },
    ]);
  });

  it('rejects a ROW with no row format before it', () => {
    expectProtocolError(
      () => parse(row((w) => w.i32(1))),
      /^ROW at byte 0: no ROWFMT or ROWFMT2 came before it/,
    );
  });

  it('decodes ORDERBY (u8 columns, the count is the length) and ORDERBY2 (u16 columns)', () => {
    expect(
      parse(
        token(TokenCode.ORDERBY, (w) => w.u8(2).u8(1)),
        token(TokenCode.ORDERBY2, (w) => w.u16(2).u16(300).u16(1)),
      ),
    ).toEqual([
      { type: 'ORDERBY', columns: [2, 1] },
      { type: 'ORDERBY2', columns: [300, 1] },
    ]);
  });

  it('decodes TABNAME and COLINFO (browse mode)', () => {
    const tabName = token(TokenCode.TABNAME, (w) => text8(text8(w, '#b'), ''));
    const colInfo = token(TokenCode.COLINFO, (w) => {
      w.u8(1).u8(1).u8(0);
      text8(
        w
          .u8(2)
          .u8(1)
          .u8(ColInfoStatus.RENAME | 0x01),
        'v',
      );
      w.u8(3).u8(0).u8(ColInfoStatus.EXPRESSION);
      w.u8(4)
        .u8(1)
        .u8(ColInfoStatus.KEY | ColInfoStatus.HIDDEN);
    });
    expect(parse(tabName, colInfo)).toEqual([
      { type: 'TABNAME', tables: ['#b', ''] },
      {
        type: 'COLINFO',
        columns: [
          { column: 1, table: 1, status: 0 },
          { column: 2, table: 1, status: 0x21, baseName: 'v' },
          { column: 3, table: 0, status: 0x04 },
          { column: 4, table: 1, status: 0x18 },
        ],
      },
    ]);
  });

  describe('COMPUTE', () => {
    const altName = (id: number, count: number) =>
      token(TokenCode.ALTNAME, (w) => {
        w.u16(id);
        for (let i = 0; i < count; i++) text8(w, '');
      });
    // As ASE 16 sent `compute count(dbid) by dbid` and `compute sum(dbid), max(dbid)` (LIVE).
    const countBy = token(TokenCode.ALTFMT, (w) => {
      w.u16(1).u8(1);
      w.u8(AltOperator.COUNT).u8(2).i32(6).u8(DataType.INT4).u8(0);
      w.u8(1).u8(2);
    });
    const sumMax = token(TokenCode.ALTFMT, (w) => {
      w.u16(2).u8(2);
      w.u8(AltOperator.SUM).u8(2).i32(6).u8(DataType.INTN).u8(4).u8(0);
      w.u8(AltOperator.MAX).u8(2).i32(6).u8(DataType.INTN).u8(2).u8(0);
      w.u8(0);
    });
    const altRow = (id: number, body: (w: ByteWriter) => void) =>
      token(TokenCode.ALTROW, (w) => body(w.u16(id)));
    const fmt = rowFmt({ name: 'dbid', dataType: DataType.INT2 });

    it('decodes ALTNAME and ALTFMT, and each ALTROW with its compute id’s format', () => {
      const tokens = parse(
        fmt,
        altName(1, 1),
        altName(2, 2),
        countBy,
        sumMax,
        row((w) => w.i16(1)),
        altRow(1, (w) => w.i32(1)),
        altRow(2, (w) => w.u8(4).i32(10).u8(2).i16(4)),
      );
      expect(tokens.slice(1, 5)).toEqual([
        { type: 'ALTNAME', id: 1, names: [''] },
        { type: 'ALTNAME', id: 2, names: ['', ''] },
        {
          type: 'ALTFMT',
          id: 1,
          columns: [
            {
              operator: 0x4b,
              operand: 2,
              status: 0,
              userType: 6,
              dataType: DataType.INT4,
              locale: '',
            },
          ],
          by: [2],
        },
        {
          type: 'ALTFMT',
          id: 2,
          columns: [
            {
              operator: 0x4d,
              operand: 2,
              status: 0,
              userType: 6,
              dataType: DataType.INTN,
              length: 4,
              locale: '',
            },
            {
              operator: 0x52,
              operand: 2,
              status: 0,
              userType: 6,
              dataType: DataType.INTN,
              length: 2,
              locale: '',
            },
          ],
          by: [],
        },
      ]);
      expect(tokens.slice(5)).toEqual([
        { type: 'ROW', values: [1] },
        { type: 'ALTROW', id: 1, values: [1] },
        { type: 'ALTROW', id: 2, values: [10, 4] },
      ]);
    });

    it('rejects an ALTROW whose compute id has no ALTFMT', () => {
      expectProtocolError(
        () =>
          parse(
            fmt,
            countBy,
            altRow(2, (w) => w.i32(1)),
          ),
        /^ALTROW at byte \d+: no ALTFMT came before it for compute id 2$/,
      );
    });

    it('forgets the compute formats at the next row format', () => {
      expectProtocolError(
        () =>
          parse(
            fmt,
            countBy,
            fmt,
            altRow(1, (w) => w.i32(1)),
          ),
        /^ALTROW at byte \d+: no ALTFMT came before it for compute id 1$/,
      );
    });
  });
});
