// Capture replay: query responses as SAP's clients and jTDS received them,
// through the token decoders at every chunk boundary, and the column
// metadata of their row formats (docs/protocol/03 §5). The jConnect
// sessions are big-endian, the others little-endian. Expected types are
// the ones jConnect's ResultSetMetaData reported (`tools/capture-sql.sh
// -j`), but for `float`, which jConnect calls `double precision`.

import { describe, expect, it } from 'vitest';
import type { Token } from '../../../../src/protocol/tokens/decoders.ts';
import type { RowFormatToken } from '../../../../src/protocol/tokens/rowfmt.ts';
import { type ColumnMetadata, columnMetadata } from '../../../../src/types/column-metadata.ts';
import { DataType } from '../../../../src/types/datatypes.ts';
import { loadCapture } from '../../../helpers/captures.ts';
import { parseTokens } from '../../../helpers/tokens.ts';

/**
 * The tokens of the response to the request whose payload contains `sql`
 * (requests and responses alternate), parsed at every chunk boundary.
 */
function response(file: string, sql: string): Token[] {
  const capture = loadCapture(file);
  const index = capture.messages.c2s.findIndex((m) => m.payload.includes(sql, 0, 'latin1'));
  const message = capture.messages.s2c[index];
  if (index < 0 || message === undefined) throw new Error(`${file}: no response to "${sql}"`);
  return parseTokens(message.payload, capture.byteOrder);
}

function isRowFormat(token: Token): token is RowFormatToken {
  return token.type === 'ROWFMT' || token.type === 'ROWFMT2';
}

/** The metadata of every result set in `tokens`. */
function resultSets(tokens: Token[]): ColumnMetadata[][] {
  return tokens.filter(isRowFormat).map((fmt) => fmt.columns.map(columnMetadata));
}

/** name, type, wire type, usertype, nullable: what every column is checked for. */
type Summary = [string, string, number, number, boolean];

function summary(columns: ColumnMetadata[]): Summary[] {
  return columns.map((c) => [c.name, c.type, c.wireType, c.userType, c.nullable]);
}

function rows(tokens: Token[]): unknown[][] {
  return tokens.flatMap((t) => (t.type === 'ROW' ? [t.values as unknown[]] : []));
}

const SELECT1 = "select 1 as one, 'abc' as s, getdate() as d";

describe('select1', () => {
  it.each(['isql', 'jconnect', 'jtds'])(
    '%s: one result set of int, varchar, datetime',
    (client) => {
      const tokens = response(`${client}/select1`, SELECT1);
      const [columns, ...others] = resultSets(tokens);
      expect(others).toEqual([]);
      expect(summary(columns ?? [])).toEqual([
        ['one', 'int', DataType.INT4, 7, false],
        ['s', 'varchar', DataType.VARCHAR, 2, false],
        ['d', 'datetime', DataType.DATETIME, 12, false],
      ]);
      // An expression has no table, so nothing but its name (03 §5.1).
      expect(columns?.[1]).toEqual({
        index: 1,
        name: 's',
        type: 'varchar',
        wireType: DataType.VARCHAR,
        userType: 2,
        length: 3,
        nullable: false,
        identity: false,
        updatable: true,
        hidden: false,
      });
      const [row, ...more] = rows(tokens);
      expect(more).toEqual([]);
      expect(row?.slice(0, 2)).toEqual([1, 'abc']);
      expect(row?.[2]).toMatch(/^2026-10-12 \d\d:\d\d:\d\d\.\d{3}$/);
    },
  );

  it('isql: gets ROWFMT, the others ROWFMT2 (they ask for wide tables)', () => {
    expect(response('isql/select1', SELECT1).find(isRowFormat)?.type).toBe('ROWFMT');
    expect(response('jtds/select1', SELECT1).find(isRowFormat)?.type).toBe('ROWFMT2');
  });
});

describe('multi', () => {
  it.each(['jconnect', 'jtds'])('%s: three result sets, the last from a table', (client) => {
    const tokens = response(`${client}/multi`, "select 1 as a select 'two' as b");
    const sets = resultSets(tokens);
    expect(sets.map(summary)).toEqual([
      [['a', 'int', DataType.INT4, 7, false]],
      [
        ['b', 'varchar', DataType.VARCHAR, 2, false],
        ['c', 'int', DataType.INT4, 7, false],
      ],
      [['name', 'varchar', DataType.VARCHAR, 18, false]],
    ]);
    expect(sets[2]?.[0]).toMatchObject({
      catalog: 'master',
      schema: 'dbo',
      table: 'sysdatabases',
      baseColumn: 'name',
    });
    expect(rows(tokens)).toEqual([[1], ['two', 3], ['master'], ['tempdb']]);
  });
});

describe('alltypes', () => {
  // NOT NULL columns but the last two, so the fixed-length datatypes.
  const expected = (bigDateTime: number, bigTime: number): Summary[] => [
    ['ti', 'tinyint', DataType.INT1, 5, false],
    ['si', 'smallint', DataType.INT2, 6, false],
    ['i', 'int', DataType.INT4, 7, false],
    ['bi', 'bigint', DataType.INT8, 43, false],
    ['ui', 'unsigned int', DataType.UINT4, 45, false],
    ['ubi', 'unsigned bigint', DataType.UINT8, 46, false],
    ['r', 'real', DataType.FLT4, 23, false],
    ['f', 'float', DataType.FLT8, 8, false],
    ['n', 'numeric', DataType.NUMN, 10, false],
    ['dec', 'decimal', DataType.DECN, 26, false],
    ['m', 'money', DataType.MONEY, 11, false],
    ['sm', 'smallmoney', DataType.SHORTMONEY, 21, false],
    ['dt', 'datetime', DataType.DATETIME, 12, false],
    ['sdt', 'smalldatetime', DataType.SHORTDATE, 22, false],
    ['d', 'date', DataType.DATE, 37, false],
    ['t', 'time', DataType.TIME, 38, false],
    ['bdt', 'bigdatetime', bigDateTime, 48, false],
    ['bt', 'bigtime', bigTime, 49, false],
    ['b', 'bit', DataType.BIT, 16, false],
    ['c', 'char', DataType.CHAR, 1, false],
    ['vc', 'varchar', DataType.VARCHAR, 2, false],
    ['uc', 'unichar', DataType.LONGBINARY, 34, false],
    ['uvc', 'univarchar', DataType.LONGBINARY, 35, false],
    ['bin', 'binary', DataType.BINARY, 3, false],
    ['vbin', 'varbinary', DataType.VARBINARY, 4, false],
    ['nulli', 'int', DataType.INTN, 7, true],
    ['nullvc', 'varchar', DataType.VARCHAR, 2, true],
  ];

  // The values as jConnect printed them, the date and time types as
  // strings to their type's precision (the default, D29).
  const values = (bigDateTime: string, bigTime: string): unknown[] => [
    255,
    -32768,
    2147483647,
    -9223372036854775808n,
    4294967295,
    18446744073709551615n,
    1.5,
    -2.25e100,
    '-1234567890123456789012345678.0123456789',
    '123.45',
    '-922337203685477.5807',
    '214748.3647',
    '2026-01-02 03:04:05.123',
    '2026-01-02 03:04:00',
    '2026-01-02',
    '03:04:05.123',
    bigDateTime,
    bigTime,
    true,
    'ab   ',
    'xyz',
    // unichar(3) NOT NULL is blank-padded (02 §3.11).
    'u  ',
    'uni',
    Buffer.from('01020304', 'hex'),
    Buffer.from('deadbeef', 'hex'),
    null,
    null,
  ];

  it.each(['isql', 'jconnect'])('%s: one column per type, every one decoded', (client) => {
    const tokens = response(`${client}/alltypes`, 'convert(tinyint, 255)');
    const [columns] = resultSets(tokens);
    expect(summary(columns ?? [])).toEqual(expected(DataType.BIGDATETIMEN, DataType.BIGTIMEN));
    expect(columns?.[8]).toMatchObject({ length: 17, precision: 38, scale: 10 });
    expect(columns?.[16]).toMatchObject({ length: 8, scale: 6 });
    expect(rows(tokens)).toEqual([values('2026-01-02 03:04:05.123456', '03:04:05.123456')]);
  });

  // jTDS doesn't ask for BIGDATETIME, so those two arrive as DATETIME, cut
  // to 1/300 s, and decode as datetimes: the string follows the wire type.
  // The driver always asks for it (02 §3.7).
  it('jtds: without the BIGDATETIME capability they arrive as DATETIME, usertype kept', () => {
    const tokens = response('jtds/alltypes', 'convert(tinyint, 255)');
    const [columns] = resultSets(tokens);
    expect(summary(columns ?? [])).toEqual(expected(DataType.DATETIME, DataType.DATETIME));
    expect(rows(tokens)).toEqual([values('2026-01-02 03:04:05.123', '1900-01-01 03:04:05.123')]);
  });
});

describe('lob', () => {
  // A 5000-character text, a 3000-byte image and a unitext with é and 中:
  // jConnect and jTDS inserted them as parameters, isql as literals.
  it.each(['isql', 'jconnect', 'jtds'])('%s: text, image and unitext decoded whole', (client) => {
    const tokens = response(`${client}/lob`, 'from #lob');
    const [columns] = resultSets(tokens);
    expect(columns?.map((c) => [c.type, c.wireType, c.userType, c.nullable])).toEqual([
      ['int', DataType.INT4, 7, false],
      ['int', DataType.INTN, 7, true],
      ['text', DataType.TEXT, 19, true],
      ['image', DataType.IMAGE, 20, true],
      ['unitext', DataType.UNITEXT, 36, true],
    ]);
    expect(rows(tokens)).toEqual([[1, 5000, 'x'.repeat(5000), Buffer.alloc(3000), 'unitext é中']]);
  });
});

describe('columns (a temp table of every column type)', () => {
  it('jconnect: names, nullability and identity as jConnect reports them', () => {
    const tokens = response('jconnect/columns', 'select * from #n');
    const [columns, sysdatabases] = resultSets(tokens);
    expect(columns?.map((c) => [c.name, c.type, c.nullable])).toEqual([
      ['a', 'varchar', false],
      ['b', 'varbinary', true],
      ['c', 'char', false],
      ['d', 'varchar', true],
      ['e', 'unichar', false],
      ['f', 'univarchar', true],
      ['g', 'tinyint', true],
      ['h', 'bigint', true],
      ['i', 'unsigned int', true],
      ['j', 'date', true],
      ['k', 'bigdatetime', true],
      ['l', 'money', true],
      ['m', 'smallmoney', true],
      ['n', 'decimal', true],
      ['o', 'numeric', false],
      ['p', 'text', true],
      ['q', 'unitext', true],
      ['r', 'image', true],
      ['s', 'binary', false],
      ['t', 'varbinary', true],
      ['u', 'real', true],
      ['v', 'float', false],
      ['w', 'bit', false],
      ['x', 'smalldatetime', true],
      ['y', 'time', false],
      ['z', 'varchar', true],
      ['id', 'numeric', false],
    ]);
    // The aliases keep their usertypes: sysname, timestamp, nchar, nvarchar, longsysname.
    expect([0, 1, 2, 3, 25].map((i) => columns?.[i]?.userType)).toEqual([18, 80, 24, 25, 42]);
    expect(columns?.filter((c) => c.identity).map((c) => c.name)).toEqual(['id']);
    expect(columns?.[26]).toMatchObject({ precision: 5, scale: 0 });
    expect(columns?.[0]).toMatchObject({
      catalog: 'tempdb',
      schema: 'dbo',
      table: '#n',
      baseColumn: 'a',
    });
    expect(sysdatabases?.map((c) => [c.name, c.catalog, c.schema, c.table])).toEqual([
      ['name', 'master', 'dbo', 'sysdatabases'],
      ['dbid', 'master', 'dbo', 'sysdatabases'],
    ]);
    // text, unitext and image are NULL: one byte, the text pointer's length.
    expect(rows(tokens)[0]?.slice(15, 18)).toEqual([null, null, null]);
  });
});

describe('browse mode', () => {
  it.each([
    ['isql/browse', 'ROWFMT'],
    ['jconnect/browse-compute', 'ROWFMT2'],
  ])('%s: TABNAME, COLINFO and the hidden key and timestamp columns', (file, format) => {
    const tokens = response(file, 'for browse');
    expect(tokens.find(isRowFormat)?.type).toBe(format);
    const [columns] = resultSets(tokens);
    expect(columns?.map((c) => [c.name, c.type, c.hidden])).toEqual([
      ['v', 'varchar', false],
      ['alias', 'varchar', false],
      ['', 'int', false],
      ['id', 'int', true],
      ['ts', 'varbinary', true],
    ]);
    expect(tokens.find((t) => t.type === 'TABNAME')).toEqual({
      type: 'TABNAME',
      tables: ['#b', ''],
    });
    expect(tokens.find((t) => t.type === 'COLINFO')).toEqual({
      type: 'COLINFO',
      columns: [
        { column: 1, table: 1, status: 0x00 },
        { column: 2, table: 1, status: 0x21, baseName: 'v' },
        { column: 3, table: 0, status: 0x04 },
        { column: 4, table: 1, status: 0x18 },
        { column: 5, table: 1, status: 0x10 },
      ],
    });
    expect(rows(tokens)[0]?.slice(0, 4)).toEqual(['x', 'x', 2, 1]);
  });
});

describe('COMPUTE', () => {
  it.each(['isql/compute', 'jconnect/browse-compute'])(
    '%s: ALTROWs between the ROWs, each read with its ALTFMT',
    (file) => {
      const tokens = response(file, 'compute sum(dbid)');
      const body = tokens.slice(tokens.findLastIndex(isRowFormat));
      const kinds = body.map((t) => t.type).filter((t) => t !== 'ROWFMT' && t !== 'ROWFMT2');
      expect(kinds).toEqual([
        'ALTNAME',
        'ALTNAME',
        'ALTFMT',
        'ALTFMT',
        'ORDERBY',
        ...['ROW', 'ALTROW', 'ROW', 'ALTROW', 'ROW', 'ALTROW', 'ROW', 'ALTROW'],
        'ALTROW',
        'DONE',
      ]);
      expect(body.find((t) => t.type === 'ORDERBY')).toEqual({ type: 'ORDERBY', columns: [2] });
      const altRows = body.flatMap((t) => (t.type === 'ALTROW' ? [[t.id, t.values]] : []));
      // count(dbid) by dbid four times, then sum(dbid) and max(dbid).
      expect(altRows).toEqual([
        [1, [1]],
        [1, [1]],
        [1, [1]],
        [1, [1]],
        [2, [10, 4]],
      ]);
      // The DONE count includes the compute rows (03 §5.3).
      expect(body.at(-1)).toMatchObject({ type: 'DONE', count: 9 });
    },
  );
});
