// The queries the differential tests run through jConnect and through the
// driver (docs/TESTING.md §4): literals of every ASE type at its
// boundaries, NULLs, the 300 datetime ticks, every byte as a character,
// LOBs, column metadata, and batches with errors, plus what of
// docs/protocol/02-datatypes.md §8 a plain query can ask.
//
// Rules for a case, since jConnect runs it in a session of its own:
// - jConnect's session is iso_1 (ours utf8), so no character outside
//   Latin-1 in the SQL text: jConnect would send it as '?'. Build others
//   with `to_unichar(<decimal code point>)`, or from UTF-16 hex in the
//   server's byte order (little-endian on x86): `convert(univarchar(2),
//   0x2d4e)` is 中. A hex literal is bytes, so `to_unichar(0x4e2d)` is
//   U+2D4E, the int those bytes make on the server, not 中.
// - Nothing that depends on the session or the moment: no getdate(),
//   @@spid, timestamp column values, `set` options left changed. Each temp
//   table has a name of its own, and is dropped by the batch that makes
//   it: a batch an error aborts leaves it behind, so no other case may
//   use it.
// - A case that raises server errors lists them (`errors`), and jConnect
//   must raise exactly those: else a case that fails on both sides alike
//   would agree while comparing nothing.
// - No line holding only `go`: it separates the cases on jConnect's stdin.

export interface Case {
  readonly name: string;
  readonly sql: string;
  /** The numbers of the server errors it raises, in order. Default none. */
  readonly errors?: readonly number[];
}

/** `select <expr> as c0, <expr> as c1...`: one row of literals. */
function selectAll(exprs: readonly string[]): string {
  return `select ${exprs.map((e, i) => `${e} as c${i}`).join(', ')}`;
}

/** The numbers 0 to 999 as a derived table `x(n)`, for one row per value. */
const DIGITS = `(select 0 as d ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => `union all select ${d}`).join(' ')})`;
const THOUSAND = `(select a.d * 100 + b.d * 10 + c.d as n from ${DIGITS} a, ${DIGITS} b, ${DIGITS} c) x`;

let tables = 0;

/** A temp table name no other case uses. */
function table(): string {
  tables += 1;
  return `#t${tables}`;
}

/**
 * Every type's literals, each as a NOT NULL expression, then (unless
 * `nullable` is false) through a nullable column, NULL included.
 */
function typeCases(type: string, literals: readonly string[], nullable = true): Case[] {
  const t = table();
  const cases: Case[] = [
    {
      name: `${type}: boundaries`,
      sql: selectAll(literals.map((l) => `convert(${type}, ${l})`)),
    },
  ];
  if (nullable) {
    cases.push({
      // As the "N" datatype, or the variable-length one.
      name: `${type}: nullable column`,
      sql: [
        `create table ${t} (k int, v ${type} null)`,
        ...literals.map((l, i) => `insert ${t} values (${i}, ${l})`),
        `insert ${t} values (${literals.length}, null)`,
        `select v from ${t} order by k`,
        `drop table ${t}`,
      ].join('\n'),
    });
  }
  return cases;
}

/** The largest magnitude numeric(p,s) holds, as a literal. */
function nines(p: number, s: number): string {
  const whole = '9'.repeat(p - s) || '0';
  return s === 0 ? whole : `${whole}.${'9'.repeat(s)}`;
}

const NUMERIC_SHAPES: readonly [number, number][] = [
  [1, 0],
  [1, 1],
  [5, 2],
  [9, 0],
  [10, 0],
  [10, 5],
  [18, 4],
  [19, 0],
  [20, 10],
  [28, 6],
  [29, 0],
  [38, 0],
  [38, 10],
  [38, 37],
  [38, 38],
];

/** 2^64 - 1 as a decimal literal. */
const U64_MAX = (2n ** 64n - 1n).toString();

export const CORPUS: readonly Case[] = [
  // Integers.
  ...typeCases('tinyint', ['0', '1', '127', '128', '254', '255']),
  ...typeCases('smallint', ['-32768', '-1', '0', '1', '255', '256', '32767']),
  ...typeCases('int', ['-2147483648', '-65536', '-1', '0', '65536', '2147483647']),
  ...typeCases('bigint', [
    '-9223372036854775808',
    '-4294967296',
    '-1',
    '0',
    '9007199254740993',
    '9223372036854775807',
  ]),
  ...typeCases('unsigned smallint', ['0', '1', '32768', '65535']),
  ...typeCases('unsigned int', ['0', '1', '2147483648', '4294967295']),
  ...typeCases('unsigned bigint', ['0', '1', '9223372036854775808', U64_MAX]),

  // Floating point.
  ...typeCases('real', [
    '0',
    '1.5',
    '1.1',
    '-0.1',
    '3.4028234e38',
    '-3.4028234e38',
    '1.17549435e-38',
    '16777217',
    '1e-30',
  ]),
  ...typeCases('float', [
    '0',
    '0.1',
    '-2.25e100',
    '1e7',
    '0.001',
    '1.7976931348623157e308',
    '-1.7976931348623157e308',
    '2.2250738585072014e-308',
    '9007199254740993',
    '123456789.123456789',
  ]),
  {
    // A -0.0e0 literal is +0 to ASE; a string converts to -0.
    name: 'float: negative zero',
    sql: "select convert(float, '-0') as nz, convert(real, '-0') as nzr, -0.0e0 as pz",
  },

  // Exact numerics.
  ...NUMERIC_SHAPES.flatMap(([p, s]) =>
    typeCases(`numeric(${p},${s})`, [
      nines(p, s),
      `-${nines(p, s)}`,
      '0',
      s > 0 ? `0.${'0'.repeat(s - 1)}1` : '1',
      s > 0 ? `-0.${'0'.repeat(s - 1)}1` : '-1',
    ]),
  ),
  ...typeCases('decimal(38,10)', ['-1234567890123456789012345678.0123456789', '0.0000000123']),
  ...typeCases('decimal(5,2)', ['123.45', '-0.01', '0']),
  ...typeCases('money', [
    '-922337203685477.5808',
    '922337203685477.5807',
    '0',
    '0.0001',
    '-0.0001',
    '1.5',
    '-123456.7891',
  ]),
  ...typeCases('smallmoney', ['-214748.3648', '214748.3647', '0', '0.0001', '-1.0001']),

  // Dates and times.
  ...typeCases('datetime', [
    "'1753-01-01'",
    "'1753-01-01 00:00:00.003'",
    "'1899-12-31 23:59:59.996'",
    "'1900-01-01'",
    "'1970-01-01'",
    "'2000-02-29 12:00:00.500'",
    "'2026-01-02 03:04:05.123'",
    "'9999-12-31 23:59:59.996'",
  ]),
  ...typeCases('smalldatetime', [
    "'1900-01-01'",
    "'1900-01-01 00:01'",
    "'2000-02-29 12:34'",
    "'2079-06-06 23:59'",
  ]),
  ...typeCases('date', [
    "'0001-01-01'",
    "'0004-02-29'",
    "'1582-10-04'",
    "'1582-10-15'",
    "'1752-09-03'",
    "'1899-12-31'",
    "'1900-01-01'",
    "'1970-01-01'",
    "'2000-02-29'",
    "'9999-12-31'",
  ]),
  ...typeCases('time', ["'00:00:00'", "'00:00:00.003'", "'12:00:00.5'", "'23:59:59.996'"]),
  ...typeCases('bigdatetime', [
    "'0001-01-01 00:00:00.000000'",
    "'0001-01-01 00:00:00.000001'",
    "'1582-10-04 23:59:59.999999'",
    "'1900-01-01'",
    "'1970-01-01 00:00:00.000001'",
    "'2026-01-02 03:04:05.123456'",
    "'9999-12-31 23:59:59.999999'",
  ]),
  ...typeCases('bigtime', ["'00:00:00'", "'00:00:00.000001'", "'12:00:00.5'", "'23:59:59.999999'"]),
  {
    // 1000 milliseconds round to every one of the 300 ticks of a second (02 §3.6).
    name: 'datetime and time: every tick of a second',
    sql: `select n, dateadd(ms, n, convert(datetime, '2026-01-02 03:04:05')) as dt,
       dateadd(ms, n, convert(time, '23:59:58')) as t
     from ${THOUSAND} order by n`,
  },
  {
    name: 'bigdatetime and bigtime: a thousand microseconds',
    sql: `select n, dateadd(us, n * 997, convert(bigdatetime, '2026-01-02 03:04:05')) as bdt,
       dateadd(us, n * 13, dateadd(ms, n * 86400, convert(bigtime, '00:00:00.000001'))) as bt
     from ${THOUSAND} order by n`,
  },
  {
    name: 'date: a thousand days apart, 0001 to 9999',
    sql: `select n, dateadd(day, n * 3652, convert(date, '0001-01-01')) as d,
       dateadd(day, n * 2930, convert(datetime, '1753-01-01')) as dt
     from ${THOUSAND} order by n`,
  },

  // Bit.
  { name: 'bit', sql: selectAll(['convert(bit, 0)', 'convert(bit, 1)', 'convert(bit, 2)']) },
  {
    name: 'bit: a column',
    sql: `create table #bit (k int, b bit) insert #bit values (1, 1) insert #bit values (2, 0)
     select b from #bit order by k drop table #bit`,
  },

  // Character data.
  ...typeCases('char(5)', ["'ab'", "'abcde'", "''", "' '", "'é'"]),
  ...typeCases('varchar(10)', ["'xyz'", "''", "' '", "'a  '", "'éèêëÿ'"]),
  ...typeCases('char(255)', ["replicate('c', 255)", "'short'"]),
  ...typeCases('char(256)', ["replicate('c', 256)", "'short'"]),
  ...typeCases('char(300)', ["replicate('c', 300)", "'short'"]),
  ...typeCases('varchar(300)', ["replicate('v', 299) + 'é'", "replicate('w', 255)"]),
  // No nullable column: the row would outgrow a 2 KB page (error 511).
  ...typeCases('varchar(16384)', ["replicate('abcdefgh', 2048)"], false),
  ...typeCases('varchar(1900)', ["replicate('abcdefgh', 237) + 'abcd'"]),
  ...typeCases('nchar(4)', ["'ab'"]),
  ...typeCases('nvarchar(10)', ["'ab'", "'é'"]),
  ...typeCases('sysname', ["'sysobjects'"]),
  ...typeCases('longsysname', [`'${'n'.repeat(255)}'`]),
  {
    // iso_1 is ISO 8859-1, the C1 controls 0x80-0x9F included.
    name: 'char(n): every byte but 0',
    sql: `select n, char(n) as c from ${THOUSAND} where n between 1 and 255 order by n`,
  },
  {
    name: 'ascii() and char() of Latin-1',
    sql: selectAll(["ascii('é')", "char(233) + char(255) + char(160) + 'x'", "upper('éàü')"]),
  },

  // Unicode: built from little-endian UTF-16 (see the rules above).
  ...typeCases('unichar(4)', ["'ab'", "'é'", '0x2d4e', '0x3dd800de']),
  ...typeCases('univarchar(10)', ["'uni'", "''", '0x2d4e8765', '0x3dd800de78004e2d', '0x0000']),
  ...typeCases('univarchar(300)', [`replicate(convert(univarchar(1), 0x2d4e), 300)`]),
  {
    name: 'to_unichar()',
    sql: selectAll([
      'to_unichar(20013)',
      'to_unichar(233)',
      'to_unichar(128512)',
      'to_unichar(0x4e2d)',
      'replicate(to_unichar(128512), 300)',
    ]),
  },
  // ASE refuses what isn't UTF-16 (error 2432), so no case can send a
  // lone surrogate; substring() of a pair gives NULL.
  { name: 'univarchar: U+FFFF', sql: 'select convert(univarchar(2), 0xffff) as c', errors: [2432] },
  {
    name: 'univarchar: a lone surrogate',
    sql: 'select convert(univarchar(2), 0x3dd8) as c',
    errors: [2432],
  },
  {
    name: 'univarchar: half of a pair',
    sql: 'select substring(convert(univarchar(10), 0x3dd800de41004200), 1, 1) as c',
  },

  // Binary.
  ...typeCases('binary(4)', ['0x01020304', '0x01', '0x0100', '0x00', '0xffffffff']),
  ...typeCases('varbinary(8)', ['0xdeadbeef', '0x00', '0x0000', '0xff']),
  ...typeCases('binary(300)', [`0x${'0102'.repeat(150)}`]),
  ...typeCases('varbinary(300)', [`0x${'ab'.repeat(300)}`, '0x00']),
  {
    // Its values differ from one session to the next, so its metadata only.
    name: 'timestamp: a column',
    sql: `create table #ts (k int, ts timestamp) insert #ts (k) values (1)
     select k, ts from #ts where 1 = 0
     select k, datalength(ts) as len from #ts
     drop table #ts`,
  },

  // LOBs.
  ...typeCases('text', ["'hello'", "''", "replicate('abcdefgh', 2048)", "'é'"]),
  ...typeCases('unitext', ["'uni'", "'é'", '0x2d4e3dd800de', 'replicate(0x2d4e, 5000)']),
  ...typeCases('image', ['0x0102', '0x00', `0x${'5a'.repeat(5000)}`]),
  {
    name: 'image: 1 MB',
    sql: (() => {
      const image = Buffer.alloc(1 << 20);
      for (let i = 0; i < image.length; i++) image[i] = (i * 7 + (i >> 8)) & 0xff;
      return `create table #img (i image null) insert #img values (0x${image.toString('hex')})
     select datalength(i) as len, i from #img drop table #img`;
    })(),
  },
  {
    name: 'text: 100 KB',
    sql: `create table #txt (t text null) insert #txt values ('${'0123456789'.repeat(10240)}')
     select datalength(t) as len, t from #txt drop table #txt`,
  },

  // Every type in one row, NOT NULL and nullable: the column metadata.
  {
    name: 'metadata: the alltypes scenario',
    sql: `select convert(tinyint, 255) as ti, convert(smallint, -32768) as si, convert(int, 2147483647) as i,
       convert(bigint, -9223372036854775808) as bi, convert(unsigned int, 4294967295) as ui,
       convert(unsigned bigint, 18446744073709551615) as ubi, convert(real, 1.5) as r,
       convert(float, -2.25e100) as f, convert(numeric(38,10), -1234567890123456789012345678.0123456789) as n,
       convert(decimal(5,2), 123.45) as dec, convert(money, -922337203685477.5807) as m,
       convert(smallmoney, 214748.3647) as sm, convert(datetime, '2026-01-02 03:04:05.123') as dt,
       convert(smalldatetime, '2026-01-02 03:04') as sdt, convert(date, '2026-01-02') as d,
       convert(time, '03:04:05.123') as t, convert(bigdatetime, '2026-01-02 03:04:05.123456') as bdt,
       convert(bigtime, '03:04:05.123456') as bt, convert(bit, 1) as b, convert(char(5), 'ab') as c,
       convert(varchar(10), 'xyz') as vc, convert(unichar(3), 'u') as uc,
       convert(univarchar(10), 'uni') as uvc, convert(binary(4), 0x01020304) as bin,
       convert(varbinary(8), 0xdeadbeef) as vbin, convert(int, null) as nulli,
       convert(varchar(10), null) as nullvc`,
  },
  {
    name: 'metadata: a table of every column type',
    sql: `create table #n (a varchar(10) not null, b varbinary(4) null, c char(3) not null,
       d nvarchar(5) null, e unichar(2) not null, f univarchar(4) null, g text null, h image null,
       i unitext null, j numeric(12,3) null, k decimal(7,0) not null, l money null,
       m smallmoney not null, n datetime null, o smalldatetime null, p date null, q time null,
       r bigdatetime null, s bigtime null, t tinyint null, u smallint not null, v int null,
       w bigint null, x unsigned int null, y real null, z float not null,
       id numeric(5,0) identity, sn sysname null, ln longsysname null, nc nchar(3) not null)
     insert #n (a, c, e, k, m, u, z, nc) values ('a', 'c', 'e', 1, 2, 3, 4.5, 'nc')
     select * from #n drop table #n`,
  },
  { name: 'metadata: unnamed columns', sql: "select 1, 'x', 2 as a, null" },
  {
    // ASE refuses two columns with the same alias (error 7348), not with the same name.
    name: 'metadata: duplicate column names',
    sql: `select a.name, b.name, a.dbid from master..sysdatabases a, master..sysdatabases b
     where a.dbid = 1 and b.dbid = 2`,
  },
  {
    name: 'metadata: a system table',
    sql: 'select name, dbid, crdate from master..sysdatabases where dbid <= 2 order by dbid',
  },

  // Batches: several result sets, messages and errors.
  {
    name: 'batch: several result sets and a print',
    sql: "select 1 as a select 'two' as b, 3 as c print 'hello' select name from master..sysdatabases where dbid < 3 order by dbid",
  },
  { name: 'batch: an empty result set', sql: 'select name from master..sysdatabases where 1 = 0' },
  { name: 'error: a missing table', sql: 'select * from no_such_table', errors: [208] },
  {
    name: 'error: raiserror between selects',
    sql: "select 2 as two raiserror 20001 'boom' select 3 as three",
    errors: [20001],
  },
  {
    name: 'error: divide by zero after rows',
    sql: `create table #z (k int, n int) insert #z values (1, 1) insert #z values (2, 0) insert #z values (3, 2)
     select 10 / n as q from #z order by k
     select 7 as after_it`,
    // It ends the batch: the rows before it come back, after_it never runs.
    errors: [3607],
  },
  { name: 'error: conversion', sql: "select convert(int, 'x') as c", errors: [249] },
  { name: 'error: arithmetic overflow', sql: 'select convert(tinyint, 256) as c', errors: [247] },

  // docs/protocol/02-datatypes.md §8, as far as a plain query asks it.
  {
    // Item 14: both clients set textsize 2147483647 after login.
    name: '§8.14: @@textsize after login',
    sql: 'select @@textsize as ts',
  },
  {
    // Item 1: neither test server has XML services (licensed separately).
    name: '§8.1: xmlparse',
    sql: "select xmlparse('<a/>') as x",
    errors: [14906],
  },
  {
    // Item 7 asks this of a utf8 server; on iso_1 the byte and character counts agree.
    name: '§8.7: datalength and char_length',
    sql: `create table #cl (c varchar(10) null, u univarchar(10) null)
     insert #cl values ('café', 0x2d4e630061006600e9006500)
     select datalength(c) as dc, char_length(c) as cc, datalength(u) as du, char_length(u) as cu, c, u
     from #cl drop table #cl`,
  },
];
