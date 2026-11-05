// Every ASE type against the live server (docs/protocol/02-datatypes.md
// §2-3, §6): the wire type and usertype each SQL type arrives as under the
// canonical capability set, so a capability change that silently
// downgrades one fails here (02 §6), and a round trip of each type at its
// boundary values, NULL included, through a table. ASE 16.0 (iso_1 server)
// and 15.7 (utf8 server) send the same wire types, but for char and varchar,
// which become LONGCHAR when the client charset takes more bytes per
// character than the server's (02 §5.2).

import { afterEach, expect, it } from 'vitest';
import { resolveConfig } from '../../src/config.ts';
import type { Token } from '../../src/protocol/tokens/decoders.ts';
import { ColumnStatus, type RowFormatToken } from '../../src/protocol/tokens/rowfmt.ts';
import { openSession, type Session } from '../../src/session/session.ts';
import { DataType, dataTypeName } from '../../src/types/datatypes.ts';
import type { Value } from '../../src/types/values.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;

const open: Session[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

/** A session, whose `runSql` gives the raw tokens (wire datatypes and all). */
async function session(): Promise<Session> {
  const s = await openSession(resolveConfig({ host, port, user, password, database }));
  open.push(s);
  return s;
}

const isFormat = (t: Token): t is RowFormatToken => t.type === 'ROWFMT' || t.type === 'ROWFMT2';

/** The last result set of `sql`: its row format and rows. Server errors fail the test. */
async function select(
  s: Session,
  sql: string,
): Promise<{ format: RowFormatToken; rows: (readonly Value[])[] }> {
  const { tokens } = await s.runSql(sql);
  const errors = tokens.flatMap((t) => (t.type === 'EED' && t.severity > 10 ? [t.message] : []));
  expect(errors).toEqual([]);
  const start = tokens.findLastIndex(isFormat);
  const format = tokens[start];
  if (format === undefined || !isFormat(format)) throw new Error(`no result set from ${sql}`);
  return {
    format,
    rows: tokens.slice(start).flatMap((t) => (t.type === 'ROW' ? [t.values] : [])),
  };
}

/** Whether char and varchar come as LONGCHAR in this session (02 §0.10, §5.2). */
async function charsExpand(s: Session): Promise<boolean> {
  const { rows } = await select(s, 'select @@client_csexpansion');
  return Number(rows[0]?.[0]) > 1;
}

const NAMES = (codes: readonly number[]): string[] => codes.map(dataTypeName);

// ---------------------------------------------------------------------------
// Wire types

/**
 * A column type, the datatype a NOT NULL and a nullable column of it
 * arrive as (`undefined` where ASE has no such column), and its usertype.
 */
type WireCase = [
  type: string,
  notNull: number | undefined,
  nullable: number | undefined,
  userType: number,
];

const WIRE_TYPES: WireCase[] = [
  ['tinyint', DataType.INT1, DataType.INTN, 5],
  ['smallint', DataType.INT2, DataType.INTN, 6],
  ['int', DataType.INT4, DataType.INTN, 7],
  ['bigint', DataType.INT8, DataType.INTN, 43],
  ['unsigned smallint', DataType.UINT2, DataType.UINTN, 44],
  ['unsigned int', DataType.UINT4, DataType.UINTN, 45],
  ['unsigned bigint', DataType.UINT8, DataType.UINTN, 46],
  ['real', DataType.FLT4, DataType.FLTN, 23],
  ['float', DataType.FLT8, DataType.FLTN, 8],
  // ASE has no nullable bit column ("can't specify Null values on a column of type BIT").
  ['bit', DataType.BIT, undefined, 16],
  ['money', DataType.MONEY, DataType.MONEYN, 11],
  ['smallmoney', DataType.SHORTMONEY, DataType.MONEYN, 21],
  ['datetime', DataType.DATETIME, DataType.DATETIMN, 12],
  ['smalldatetime', DataType.SHORTDATE, DataType.DATETIMN, 22],
  ['date', DataType.DATE, DataType.DATEN, 37],
  ['time', DataType.TIME, DataType.TIMEN, 38],
  // Always the "N" token (02 §2.4).
  ['bigdatetime', DataType.BIGDATETIMEN, DataType.BIGDATETIMEN, 48],
  ['bigtime', DataType.BIGTIMEN, DataType.BIGTIMEN, 49],
  ['numeric(10,2)', DataType.NUMN, DataType.NUMN, 10],
  ['decimal(10,2)', DataType.DECN, DataType.DECN, 26],
  ['char(10)', DataType.CHAR, DataType.VARCHAR, 1],
  ['varchar(10)', DataType.VARCHAR, DataType.VARCHAR, 2],
  ['nchar(10)', DataType.CHAR, DataType.VARCHAR, 24],
  ['nvarchar(10)', DataType.VARCHAR, DataType.VARCHAR, 25],
  ['sysname', DataType.VARCHAR, DataType.VARCHAR, 18],
  ['longsysname', DataType.VARCHAR, DataType.VARCHAR, 42],
  ['char(300)', DataType.LONGCHAR, DataType.LONGCHAR, 1],
  ['varchar(300)', DataType.LONGCHAR, DataType.LONGCHAR, 2],
  ['unichar(10)', DataType.LONGBINARY, DataType.LONGBINARY, 34],
  ['univarchar(10)', DataType.LONGBINARY, DataType.LONGBINARY, 35],
  ['binary(10)', DataType.BINARY, DataType.VARBINARY, 3],
  ['varbinary(10)', DataType.VARBINARY, DataType.VARBINARY, 4],
  ['binary(300)', DataType.LONGBINARY, DataType.LONGBINARY, 3],
  ['varbinary(300)', DataType.LONGBINARY, DataType.LONGBINARY, 4],
  // A table has one timestamp column at most.
  ['timestamp', DataType.VARBINARY, undefined, 80],
  ['text', DataType.TEXT, DataType.TEXT, 19],
  ['image', DataType.IMAGE, DataType.IMAGE, 20],
  ['unitext', DataType.UNITEXT, DataType.UNITEXT, 36],
];

/**
 * The systypes rows no column can have: the "N" forms, which the server
 * picks for nullable columns, and the locators, which only variables and
 * parameters can be (checked below).
 */
const NOT_COLUMN_TYPES = new Set([
  'extended type',
  'intn',
  'uintn',
  'floatn',
  'moneyn',
  'datetimn',
  'daten',
  'timen',
  'decimaln',
  'numericn',
  'bigdatetimen',
  'bigtimen',
  'text_locator',
  'image_locator',
  'unitext_locator',
]);

/** The systypes name of a column type: `numeric(10,2)` is `numeric`, `unsigned int` `uint`. */
const SYSTYPES_NAMES: ReadonlyMap<string, string> = new Map([
  ['unsigned smallint', 'usmallint'],
  ['unsigned int', 'uint'],
  ['unsigned bigint', 'ubigint'],
]);
const baseName = (type: string): string => {
  const name = type.replace(/\(.*$/, '');
  return SYSTYPES_NAMES.get(name) ?? name;
};

describeIntegration('wire types', () => {
  it('cover every system type in systypes', async () => {
    const s = await session();
    const { rows } = await select(s, 'select name from systypes where usertype < 100');
    const covered = new Set(WIRE_TYPES.map(([type]) => baseName(type)));
    const missing = rows
      .map(([name]) => String(name).trim())
      .filter((name) => !(covered.has(name) || NOT_COLUMN_TYPES.has(name)));
    expect(missing).toEqual([]);
  });

  it('of every column type, NOT NULL and nullable, under the canonical capabilities', async () => {
    const s = await session();
    const columns = WIRE_TYPES.flatMap(([type, notNull, nullable], i) => [
      ...(notNull === undefined ? [] : [`n${i} ${type} not null`]),
      ...(nullable === undefined ? [] : [`z${i} ${type} null`]),
    ]);
    const { format } = await select(s, `create table #w (${columns.join(', ')}) select * from #w`);
    const expands = await charsExpand(s);
    const wide = (d: number): number =>
      expands && (d === DataType.CHAR || d === DataType.VARCHAR) ? DataType.LONGCHAR : d;
    const expected = WIRE_TYPES.flatMap(([type, notNull, nullable, userType]) => [
      ...(notNull === undefined ? [] : [[type, 'not null', dataTypeName(wide(notNull)), userType]]),
      ...(nullable === undefined ? [] : [[type, 'null', dataTypeName(wide(nullable)), userType]]),
    ]);
    // The type from the column's name, its nullability from the status bit.
    const received = format.columns.map((c) => [
      WIRE_TYPES[Number(c.column?.slice(1))]?.[0],
      (c.status & ColumnStatus.NULL_ALLOWED) === 0 ? 'not null' : 'null',
      dataTypeName(c.dataType),
      c.userType,
    ]);
    expect(received).toEqual(expected);
  });

  it.each([
    ['text_locator', 6, "convert(text, 'abc')"],
    ['image_locator', 7, 'convert(image, 0x0102)'],
    ['unitext_locator', 8, "convert(unitext, 'abc')"],
  ])('of a %s variable: BLOB of blob type %i, usertype 0', async (type, blobType, lob) => {
    // Locators arrive without request capability 101 (LOBLOCATOR) too (02 §3.14).
    const s = await session();
    const { format, rows } = await select(
      s,
      `declare @l ${type} select @l = create_locator(${type}, ${lob}) select @l as l`,
    );
    expect(format.columns.map((c) => [c.dataType, c.blobType, c.userType])).toEqual([
      [DataType.BLOB, blobType, 0],
    ]);
    // The locator: 24 opaque bytes, valid in this transaction (02 §3.14).
    const [[locator] = []] = rows;
    expect(locator).toBeInstanceOf(Buffer);
    expect((locator as Buffer).length).toBe(24);
  });

  it('of a NULL locator: NULL, and the row read to its end', async () => {
    // A NULL locator has a locator length of 0 (LIVE).
    const s = await session();
    const { rows } = await select(s, 'declare @l text_locator select @l as l, 1 as after');
    expect(rows).toEqual([[null, 1]]);
  });

  it('of literals: the fixed tokens, and UTF-16 for a character outside the BMP', async () => {
    const s = await session();
    const { format } = await select(
      s,
      `select convert(unsigned smallint, 1) as us, convert(date, '2026-01-02') as d,
              convert(time, '01:02:03') as t, convert(bigdatetime, '2026-01-02') as bdt,
              to_unichar(128512) as emoji, convert(unitext, 'u') as ut`,
    );
    expect(NAMES(format.columns.map((c) => c.dataType))).toEqual(
      NAMES([
        DataType.UINT2,
        DataType.DATE,
        DataType.TIME,
        DataType.BIGDATETIMEN,
        DataType.LONGBINARY,
        DataType.UNITEXT,
      ]),
    );
    // An emoji is 4 bytes of UTF-16 under a format length of 2 (02 §0.9).
    expect(format.columns[4]).toMatchObject({ userType: 35, length: 2 });
  });
});

// ---------------------------------------------------------------------------
// Round trips

/** A column type, and literals of it with the values they come back as. NULL is added to each. */
type RoundTrip = [type: string, values: [literal: string, value: Value][]];

const NINES_38 = '9'.repeat(38);

const ROUND_TRIPS: RoundTrip[] = [
  [
    'tinyint',
    [
      ['0', 0],
      ['255', 255],
    ],
  ],
  [
    'smallint',
    [
      ['-32768', -32768],
      ['32767', 32767],
    ],
  ],
  [
    'int',
    [
      ['-2147483648', -2147483648],
      ['2147483647', 2147483647],
    ],
  ],
  [
    'bigint',
    [
      ['-9223372036854775808', -(2n ** 63n)],
      ['9223372036854775807', 2n ** 63n - 1n],
    ],
  ],
  [
    'unsigned smallint',
    [
      ['0', 0],
      ['65535', 65535],
    ],
  ],
  [
    'unsigned int',
    [
      ['0', 0],
      ['4294967295', 4294967295],
    ],
  ],
  [
    'unsigned bigint',
    [
      ['0', 0n],
      ['18446744073709551615', 2n ** 64n - 1n],
    ],
  ],
  [
    'real',
    [
      ['1.5', 1.5],
      ['-3.4e38', Math.fround(-3.4e38)],
    ],
  ],
  [
    'float',
    [
      ['-2.25e100', -2.25e100],
      ['1e308', 1e308],
    ],
  ],
  [
    'money',
    [
      ['-922337203685477.5808', '-922337203685477.5808'],
      ['922337203685477.5807', '922337203685477.5807'],
    ],
  ],
  [
    'smallmoney',
    [
      ['-214748.3648', '-214748.3648'],
      ['214748.3647', '214748.3647'],
    ],
  ],
  [
    'datetime',
    [
      ["'1753-01-01'", new Date('1753-01-01T00:00:00.000Z')],
      ["'9999-12-31 23:59:59.996'", new Date('9999-12-31T23:59:59.996Z')],
    ],
  ],
  [
    'smalldatetime',
    [
      ["'1900-01-01'", new Date('1900-01-01T00:00:00.000Z')],
      ["'2079-06-06 23:59'", new Date('2079-06-06T23:59:00.000Z')],
    ],
  ],
  [
    'date',
    [
      ["'0001-01-01'", new Date('0001-01-01T00:00:00.000Z')],
      ["'9999-12-31'", new Date('9999-12-31T00:00:00.000Z')],
    ],
  ],
  [
    'time',
    [
      ["'00:00:00'", new Date('1900-01-01T00:00:00.000Z')],
      ["'23:59:59.996'", new Date('1900-01-01T23:59:59.996Z')],
    ],
  ],
  [
    'bigdatetime',
    [
      ["'0001-01-01 00:00:00.000000'", new Date('0001-01-01T00:00:00.000Z')],
      // A Date holds milliseconds: the microseconds are cut (02 §3.7).
      ["'9999-12-31 23:59:59.999999'", new Date('9999-12-31T23:59:59.999Z')],
    ],
  ],
  [
    'bigtime',
    [
      ["'00:00:00.000000'", new Date('1900-01-01T00:00:00.000Z')],
      ["'23:59:59.999999'", new Date('1900-01-01T23:59:59.999Z')],
    ],
  ],
  [
    'numeric(38,0)',
    [
      [`-${NINES_38}`, `-${NINES_38}`],
      [NINES_38, NINES_38],
    ],
  ],
  [
    'numeric(38,38)',
    [
      [`-0.${NINES_38}`, `-0.${NINES_38}`],
      [`0.${'0'.repeat(37)}1`, `0.${'0'.repeat(37)}1`],
    ],
  ],
  [
    'decimal(5,2)',
    [
      ['-999.99', '-999.99'],
      ['0', '0.00'],
    ],
  ],
  [
    'bit',
    [
      ['0', false],
      ['1', true],
    ],
  ],
  // A nullable char comes with its trailing blanks stripped (02 §3.9).
  [
    'char(5)',
    [
      ["'ab'", 'ab'],
      ["'abcde'", 'abcde'],
      // Five bytes in utf8 too, which is what a char(5) holds on a utf8 server.
      ["'café'", 'café'],
    ],
  ],
  [
    'varchar(10)',
    [
      ["''", ' '],
      ["'café'", 'café'],
    ],
  ],
  ['nchar(5)', [["'ab'", 'ab']]],
  ['nvarchar(10)', [["'ab'", 'ab']]],
  ['sysname', [["'sysobjects'", 'sysobjects']]],
  ['longsysname', [[`'${'n'.repeat(255)}'`, 'n'.repeat(255)]]],
  [
    'unichar(4)',
    [
      ["'ab'", 'ab'],
      ["'é'", 'é'],
    ],
  ],
  [
    'univarchar(10)',
    [
      ["''", ' '],
      ["'café'", 'café'],
      // Beyond the BMP: a surrogate pair in UTF-16 (02 §3.11).
      // The SQL text is utf8; the server converts the literal.
      ["'\u{1f600}x'", '\u{1f600}x'],
      ["'中文'", '中文'],
    ],
  ],
  [
    'binary(4)',
    [
      ['0x01', Buffer.from('01', 'hex')],
      ['0xffffffff', Buffer.from('ffffffff', 'hex')],
    ],
  ],
  [
    'varbinary(300)',
    [
      ['0x00', Buffer.from('00', 'hex')],
      [`0x${'ab'.repeat(300)}`, Buffer.alloc(300, 0xab)],
    ],
  ],
  // Over 255 bytes: LONGCHAR and LONGBINARY whatever the charset (02 §2.4). The
  // lengths are bytes, so the é (two in utf8) keeps it within 300 on a utf8 server.
  ['char(300)', [["replicate('c', 300)", 'c'.repeat(300)]]],
  ['varchar(300)', [["replicate('v', 298) + 'é'", `${'v'.repeat(298)}é`]]],
  ['binary(300)', [[`0x${'0102'.repeat(150)}`, Buffer.from('0102'.repeat(150), 'hex')]]],
  [
    'text',
    [
      ["''", ' '],
      // 16 KB.
      ["replicate('abcdefgh', 2048)", 'abcdefgh'.repeat(2048)],
      ["'café'", 'café'],
    ],
  ],
  [
    'unitext',
    [
      ["'café'", 'café'],
      ["'\u{1f600}中'", '\u{1f600}中'],
      ['replicate(to_unichar(128512), 4096)', '\u{1f600}'.repeat(4096)],
    ],
  ],
  [
    'image',
    [
      ['0x00', Buffer.from('00', 'hex')],
      ['0x0102', Buffer.from('0102', 'hex')],
    ],
  ],
];

describeIntegration('round trips', () => {
  it.each(ROUND_TRIPS)('%s: boundary values and NULL', async (type, values) => {
    const s = await session();
    // A bit column can't be NULL.
    const nullable = type !== 'bit';
    const inserts = values.map(([literal], i) => `insert #rt values (${i}, ${literal})`);
    if (nullable) inserts.push(`insert #rt values (${values.length}, null)`);
    const { rows } = await select(
      s,
      `create table #rt (k int, v ${type} ${nullable ? 'null' : 'not null'})
       ${inserts.join('\n')}
       select v from #rt order by k`,
    );
    expect(rows).toEqual([...values.map(([, value]) => [value]), ...(nullable ? [[null]] : [])]);
  });

  it('a 1 MB image', async () => {
    const s = await session();
    const image = Buffer.alloc(1 << 20);
    for (let i = 0; i < image.length; i++) image[i] = (i * 7 + (i >> 8)) & 0xff;
    const { rows } = await select(
      s,
      `create table #img (i image null)
       insert #img values (0x${image.toString('hex')})
       select datalength(i), i from #img`,
    );
    const [[length, value] = [], ...more] = rows;
    expect(more).toEqual([]);
    expect(length).toBe(image.length);
    expect(Buffer.isBuffer(value) && value.equals(image)).toBe(true);
  });

  it('NOT NULL columns of the fixed-length types, with bytes that show the byte order', async () => {
    // A nullable column comes as the "N" token; these come as the fixed ones (02 §2.4).
    const s = await session();
    const { format, rows } = await select(
      s,
      `create table #fix (si smallint, i int, bi bigint, us unsigned smallint, ui unsigned int,
         ubi unsigned bigint, r real, f float, m money, sm smallmoney, dt datetime,
         sdt smalldatetime, d date, t time, ts timestamp)
       insert #fix (si, i, bi, us, ui, ubi, r, f, m, sm, dt, sdt, d, t) values (
         -258, -16909060, -72623859790382856, 258, 2147549699, 9223654062804763655,
         -1.25, 3.0e-5, -1234567.8901, 1234.5678, '1900-01-02 01:02:03.330',
         '1900-01-02 01:02', '2026-10-12', '13:14:15.996')
       select * from #fix`,
    );
    expect(NAMES(format.columns.map((c) => c.dataType))).toEqual(
      NAMES([
        DataType.INT2,
        DataType.INT4,
        DataType.INT8,
        DataType.UINT2,
        DataType.UINT4,
        DataType.UINT8,
        DataType.FLT4,
        DataType.FLT8,
        DataType.MONEY,
        DataType.SHORTMONEY,
        DataType.DATETIME,
        DataType.SHORTDATE,
        DataType.DATE,
        DataType.TIME,
        DataType.VARBINARY,
      ]),
    );
    const [row = [], ...more] = rows;
    expect(more).toEqual([]);
    expect(row.slice(0, -1)).toEqual([
      -258,
      -16909060,
      -72623859790382856n,
      258,
      2147549699,
      9223654062804763655n,
      -1.25,
      3.0e-5,
      '-1234567.8901',
      '1234.5678',
      new Date('1900-01-02T01:02:03.330Z'),
      new Date('1900-01-02T01:02:00.000Z'),
      new Date('2026-10-12T00:00:00.000Z'),
      new Date('1900-01-01T13:14:15.996Z'),
    ]);
    // timestamp: an opaque 8-byte row version, never a date (02 §3.10).
    expect(row.at(-1)).toBeInstanceOf(Buffer);
    expect((row.at(-1) as Buffer).length).toBe(8);
  });

  it('a value cut to nothing by set textsize: empty, not NULL', async () => {
    const s = await session();
    const { rows } = await select(
      s,
      `create table #cut (u unitext null)
       insert #cut values ('abc')
       set textsize 1
       select u, datalength(u) from #cut
       set textsize 2147483647`,
    );
    expect(rows).toEqual([['', 6]]);
  });

  it('NOT NULL char and unichar come blank-padded', async () => {
    const s = await session();
    const { rows } = await select(
      s,
      `create table #pad (c char(5) not null, u unichar(4) not null)
       insert #pad values ('ab', 'é')
       select c, u from #pad`,
    );
    expect(rows).toEqual([['ab   ', 'é   ']]);
  });
});
