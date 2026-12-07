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
import { TOKEN_DECODERS, type Token } from '../../../../src/protocol/tokens/decoders.ts';
import { TokenCode } from '../../../../src/protocol/tokens/index.ts';
import { decodeRow } from '../../../../src/protocol/tokens/row.ts';
import { ColumnStatus } from '../../../../src/protocol/tokens/rowfmt.ts';
import {
  createParseContext,
  type TokenFramer,
  TokenStreamParser,
  withFraming,
} from '../../../../src/protocol/tokens/token-stream-parser.ts';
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
    // INTERVAL, which has no decoder, gives its bytes as sent.
    const undecoded = new Set<number>([DataType.INTERVAL]);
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
        w.u8(8).u64(0x00e3_3a66_229d_3a00n);
        w.u8(2).i16(-3);
        w.u8(0);
      }),
    );
    expect(rows[1]).toEqual({
      type: 'ROW',
      // numeric(4,1): sign 0, big-endian magnitude 256 at scale 1.
      values: ['abc', null, '25.6', '2026-10-12 13:14:15.123456', -3, null],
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
      row((w) => w.u32(long.length).bytes(long).u32(0).u32(4).u16(0xd83d).u16(0xdca9)),
    );
    // The format length of a unichar is no limit on its value's (02 §0.9).
    expect(rows[1]).toEqual({ type: 'ROW', values: ['a'.repeat(300), null, '\u{1f4a9}'] });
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
        w.u8(16).bytes(Buffer.alloc(24, 0xff)).u32(2).u16(0x61);
      }),
    );
    expect(rows[0]).toMatchObject({ columns: [{ tableName: '#tt', length: 32768 }, {}, {}] });
    // TEXT in the session charset, UNITEXT in UTF-16 in the session byte order.
    expect(rows[1]).toEqual({ type: 'ROW', values: ['hello', null, 'a'] });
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
    // Long binary as bytes, long char as text (02 §3.13).
    expect(rows[1]).toEqual({ type: 'ROW', values: [Buffer.from([1, 2, 3]), null, 'z'] });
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

  it('decodes a row of several big LOBs once, however many packets it spans (#90)', () => {
    const ptr = { info: (i: ByteWriter) => text16(i.u32(0x7fff_ffff), 't') };
    const fmt = rowFmt(
      { dataType: DataType.TEXT, ...ptr },
      { dataType: DataType.TEXT, ...ptr },
      { dataType: DataType.IMAGE, ...ptr },
      { dataType: DataType.BLOB, info: (i) => text16(i.u8(3), '') },
      { dataType: DataType.INT4 },
    );
    const size = 64 * 1024;
    const a = 'a'.repeat(size);
    const b = 'b'.repeat(size);
    const c = Buffer.alloc(size, 0xcc);
    const textPtr = (w: ByteWriter, data: Buffer) =>
      w.u8(16).bytes(Buffer.alloc(24, 0x11)).u32(data.length).bytes(data);
    const input = Buffer.concat([
      fmt,
      row((w) => {
        textPtr(w, Buffer.from(a));
        textPtr(w, Buffer.from(b));
        textPtr(w, c);
        // A BLOB in 1 KiB chunks.
        w.u8(0).u16(0);
        for (let at = 0; at < size; at += 1024) w.u32(0x8000_0400).bytes(Buffer.alloc(1024, 0x64));
        w.u32(0);
        w.i32(42);
      }),
    ]);
    const ctx = createParseContext(order);
    let texts = 0;
    ctx.decodeText = (bytes) => {
      // The LOB texts, not the format's names.
      if (bytes.length === size) texts++;
      return bytes.toString('utf8');
    };
    let rows = 0;
    const counted = withFraming((reader, context) => {
      rows++;
      return decodeRow(reader, context);
    }, decodeRow.frame as TokenFramer);
    const parser = new TokenStreamParser({
      decoders: new Map([...TOKEN_DECODERS, [TokenCode.ROW, counted]]),
      context: ctx,
    });
    const tokens: Token[] = [];
    // 512-byte packets: the row spans about 500 of them.
    for (let at = 0; at < input.length; at += 512) {
      parser.push(input.subarray(at, at + 512));
      for (let t = parser.next(); t !== undefined; t = parser.next()) tokens.push(t);
    }
    parser.endMessage();
    expect(tokens[1]).toEqual({
      type: 'ROW',
      values: [a, b, c, 'd'.repeat(size), 42],
    });
    // One try on the first packet, then one decode once all of it is there.
    expect(rows).toBe(2);
    expect(texts).toBe(3);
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

    // `compute max(u), count(u)` over a unichar(5) u: the unichar's 4-byte
    // length is counted as one byte, so the declared length is 3 short (LIVE).
    const unicharBody = (w: ByteWriter) => {
      w.u16(1).u8(2);
      w.u8(AltOperator.MAX).u8(1).i32(34).u8(DataType.LONGBINARY).u32(10).u8(0);
      w.u8(AltOperator.COUNT_BIG).u8(1).i32(34).u8(DataType.INT8).u8(0);
      w.u8(0);
    };
    const withLength = (delta: number, padding = 0) => {
      const whole = token(TokenCode.ALTFMT, (w) => {
        unicharBody(w);
        for (let i = 0; i < padding; i++) w.u8(0xee);
      });
      const length = whole.length - 3 + delta;
      if (order === 'le') whole.writeUInt16LE(length, 1);
      else whole.writeUInt16BE(length, 1);
      return whole;
    };
    const unicharFmt = rowFmt({
      name: 'u',
      userType: 34,
      dataType: DataType.LONGBINARY,
      info: (w) => w.u32(10),
    });
    const afterIt = [row((w) => w.u32(0)), altRow(1, (w) => w.u32(0).i64(3n))];

    it('reads an ALTFMT whose length falls short, as ASE sends one with a 4-byte length field', () => {
      const tokens = parse(unicharFmt, withLength(-3), ...afterIt);
      expect(tokens[1]).toMatchObject({
        type: 'ALTFMT',
        columns: [
          { operator: AltOperator.MAX, userType: 34, dataType: DataType.LONGBINARY, length: 10 },
          { operator: AltOperator.COUNT_BIG, dataType: DataType.INT8 },
        ],
        by: [],
      });
      expect(tokens.slice(2)).toEqual([
        { type: 'ROW', values: [null] },
        { type: 'ALTROW', id: 1, values: [null, 3n] },
      ]);
    });

    it('skips what an ALTFMT declares past its content', () => {
      const tokens = parse(unicharFmt, withLength(0, 3), ...afterIt);
      expect(tokens.map((t) => t.type)).toEqual(['ROWFMT', 'ALTFMT', 'ROW', 'ALTROW']);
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
