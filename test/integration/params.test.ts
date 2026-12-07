// conn.query(sql, params) against the live server (docs/protocol/03 §2.2,
// 02 §3.9-3.16): every type through `select ?` and through a column, NULLs,
// injection attempts, text the server's charset can't hold, values past
// the 16 384-byte LONGCHAR cap up to 1 MB, and thousands of parameters.
// Run against the iso_1 16.0 server and the utf8 15.7 one (docs/TESTING.md).

import { randomBytes } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { type Connection, connect } from '../../src/connection.ts';
import { AseError, ServerError } from '../../src/errors.ts';
import type { Params } from '../../src/sql/placeholders.ts';
import { sql } from '../../src/sql/statement.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;

const open: Connection[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

async function connection(charset?: string): Promise<Connection> {
  const conn = await connect({ host, port, user, password, database, charset });
  open.push(conn);
  return conn;
}

/** The server's own charset (02 §5.1): iso_1 on the 16.0 test server, utf8 on the 15.7 one. */
async function serverCharset(conn: Connection): Promise<string> {
  const { rows } = await conn.query<[string]>(
    `select cs.name from master..syscharsets cs, master..sysconfigures c
     where c.name = 'default character set id' and cs.id = c.value
     and cs.type between 1000 and 1999`,
    undefined,
    { rowMode: 'array' },
  );
  return rows[0]?.[0] ?? '';
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

/** The one row of `select ? as v...`, by column. */
async function selectRow(
  conn: Connection,
  text: string,
  params: Params,
): Promise<Record<string, unknown>> {
  const { rows } = await conn.query(text, params);
  expect(rows).toHaveLength(1);
  return rows[0] as Record<string, unknown>;
}

/** A value of each type, given or inferred, and what it reads back as by default. */
const TYPES: readonly { name: string; column: string; value: unknown; back: unknown }[] = [
  { name: 'bit', column: 'bit', value: true, back: true },
  { name: 'tinyint', column: 'tinyint', value: { type: sql.TinyInt, value: 255 }, back: 255 },
  {
    name: 'smallint',
    column: 'smallint',
    value: { type: sql.SmallInt, value: -32768 },
    back: -32768,
  },
  { name: 'int', column: 'int', value: 42, back: 42 },
  { name: 'bigint', column: 'bigint', value: 9007199254740993n, back: 9007199254740993n },
  { name: 'bigint2', column: 'bigint', value: 2 ** 40, back: 1099511627776n },
  {
    name: 'usmallint',
    column: 'unsigned smallint',
    value: { type: sql.UnsignedSmallInt, value: 65535 },
    back: 65535,
  },
  {
    name: 'uint',
    column: 'unsigned int',
    value: { type: sql.UnsignedInt, value: 4294967295 },
    back: 4294967295,
  },
  { name: 'ubigint', column: 'unsigned bigint', value: 2n ** 64n - 1n, back: 2n ** 64n - 1n },
  { name: 'real', column: 'real', value: { type: sql.Real, value: 1.5 }, back: 1.5 },
  { name: 'float', column: 'float', value: -2.25e100, back: -2.25e100 },
  {
    name: 'numeric',
    column: 'numeric(38,10)',
    value: { type: sql.Numeric(38, 10), value: '-1234567890123456789012345678.0123456789' },
    back: '-1234567890123456789012345678.0123456789',
  },
  { name: 'numeric2', column: 'numeric(38,0)', value: 10n ** 30n, back: (10n ** 30n).toString() },
  {
    name: 'decimal',
    column: 'decimal(5,2)',
    value: { type: sql.Decimal(5, 2), value: '123.45' },
    back: '123.45',
  },
  {
    name: 'money',
    column: 'money',
    value: { type: sql.Money, value: '-922337203685477.5807' },
    back: '-922337203685477.5807',
  },
  {
    name: 'smallmoney',
    column: 'smallmoney',
    value: { type: sql.SmallMoney, value: '214748.3647' },
    back: '214748.3647',
  },
  {
    name: 'datetime',
    column: 'datetime',
    value: { type: sql.DateTime, value: '2026-01-02 03:04:05.123' },
    back: '2026-01-02 03:04:05.123',
  },
  {
    name: 'smalldatetime',
    column: 'smalldatetime',
    value: { type: sql.SmallDateTime, value: '2026-01-02 03:04:29' },
    back: '2026-01-02 03:04:00',
  },
  {
    name: 'date',
    column: 'date',
    value: { type: sql.Date, value: '2026-01-02' },
    back: '2026-01-02',
  },
  {
    name: 'time',
    column: 'time',
    value: { type: sql.Time, value: '13:14:15.996' },
    back: '13:14:15.996',
  },
  {
    name: 'bigdatetime',
    column: 'bigdatetime',
    value: new Date('2026-01-02T03:04:05.123Z'),
    back: '2026-01-02 03:04:05.123000',
  },
  {
    name: 'bigtime',
    column: 'bigtime',
    value: { type: sql.BigTime, value: '13:14:15.123456' },
    back: '13:14:15.123456',
  },
  { name: 'varchar', column: 'varchar(20)', value: 'café', back: 'café' },
  { name: 'varchar2', column: 'varchar(20)', value: '', back: ' ' },
  {
    name: 'char',
    column: 'char(5)',
    value: { type: sql.Char(5), value: 'ab' },
    back: 'ab',
  },
  { name: 'univarchar', column: 'univarchar(20)', value: 'a中😀', back: 'a中😀' },
  {
    name: 'unichar',
    column: 'unichar(5)',
    value: { type: sql.UniChar(5), value: 'a中' },
    back: 'a中',
  },
  { name: 'text', column: 'text', value: { type: sql.Text, value: 'tx' }, back: 'tx' },
  { name: 'unitext', column: 'unitext', value: { type: sql.UniText, value: 'u中' }, back: 'u中' },
  {
    name: 'varbinary',
    column: 'varbinary(20)',
    value: Buffer.of(1, 2, 3),
    back: Buffer.of(1, 2, 3),
  },
  { name: 'varbinary2', column: 'varbinary(20)', value: Buffer.alloc(0), back: Buffer.of(0) },
  {
    name: 'binary',
    column: 'binary(4)',
    value: { type: sql.Binary(4), value: Buffer.of(1) },
    back: Buffer.of(1),
  },
  {
    name: 'image',
    column: 'image',
    value: { type: sql.Image, value: Buffer.of(9) },
    back: Buffer.of(9),
  },
];

describeIntegration('query(sql, params)', () => {
  it('every type round-trips through select ?', async () => {
    const conn = await connection();
    const row = await selectRow(
      conn,
      `select ${TYPES.map((t) => `? as ${t.name}`).join(', ')}`,
      TYPES.map((t) => t.value),
    );
    expect(row).toEqual(Object.fromEntries(TYPES.map((t) => [t.name, t.back])));
  });

  it('every type round-trips through insert ... values (?) and a column of the type', async () => {
    const conn = await connection();
    // Nullable columns, so char and binary keep no trailing blanks or
    // zeros (02 §6); but a bit column can't be.
    const nullable = (t: (typeof TYPES)[number]) => (t.column === 'bit' ? 'not null' : 'null');
    await conn.query(
      `create table #types (id int, ${TYPES.map((t) => `${t.name} ${t.column} ${nullable(t)}`).join(', ')})`,
    );
    const insert = `insert #types values (?, ${TYPES.map(() => '?').join(', ')})`;
    const inserted = await conn.query(insert, [1, ...TYPES.map((t) => t.value)]);
    expect(inserted.rowCounts).toEqual([1]);
    // An untyped NULL is VARBINARY, which goes into every column but text
    // (error 206 on 16.0): there, a NULL of the column's type.
    const nulls = TYPES.map((t) => {
      if (t.column === 'bit') return false;
      return t.column === 'text' || t.column === 'unitext' ? { type: t.column, value: null } : null;
    });
    await conn.query(insert, [2, ...nulls]);
    const { rows } = await conn.query('select * from #types order by id');
    expect(rows).toEqual([
      { id: 1, ...Object.fromEntries(TYPES.map((t) => [t.name, t.back])) },
      {
        id: 2,
        ...Object.fromEntries(TYPES.map((t) => [t.name, t.column === 'bit' ? false : null])),
      },
    ]);
    // And read back as a parameter's comparison finds them.
    const where = TYPES.filter((t) => !['text', 'unitext', 'image'].includes(t.column));
    const found = await conn.query(
      `select id from #types where ${where.map((t) => `${t.name} = ?`).join(' and ')}`,
      where.map((t) => t.value),
    );
    expect(found.rows).toEqual([{ id: 1 }]);
  });

  it('injection attempts are inert', async () => {
    const conn = await connection();
    await conn.query('create table #victim (s varchar(100) null)');
    const attempts = [
      "'; drop table #victim --",
      "' or 1=1 --",
      "x'); delete #victim; select ('",
      '1; select 2',
      '?',
      ':name',
      '@p1',
      "' + char(39) + '",
      "\\'; drop table #victim; --",
      '/* */ drop table #victim',
    ];
    for (const attempt of attempts) {
      expect(await selectRow(conn, 'select ? as v', [attempt])).toEqual({ v: attempt });
      expect(await selectRow(conn, 'select :s as v', { s: attempt })).toEqual({ v: attempt });
      const result = await conn.query('insert #victim values (?)', [attempt]);
      expect(result.resultSets).toEqual([]);
    }
    const { rows } = await conn.query('select s from #victim');
    expect(rows.map((r) => r.s)).toEqual(attempts);
  });

  it("text the server's charset can't hold goes as UTF-16 and arrives whole", async () => {
    const conn = await connection();
    const server = await serverCharset(conn);
    const text = 'a中😀€ż';
    expect(await selectRow(conn, 'select ? as v, char_length(?) as n', [text, text])).toEqual({
      v: text,
      n: server === 'utf8' ? text.length - 1 : text.length,
    });
    await conn.query('create table #u (u univarchar(20) null, t unitext null)');
    await conn.query('insert #u values (?, ?)', [text, text]);
    expect((await conn.query('select u, t from #u where u = ?', [text])).rows).toEqual([
      { u: text, t: text },
    ]);
    // A U+0000, which a converted string would end at (02 §5.2).
    expect(await selectRow(conn, 'select ? as v', ['a\0b'])).toEqual({ v: 'a\0b' });
    if (server === 'iso_1') {
      // What iso_1 holds goes as varchar, so an index on a varchar column serves it (02 §3.16).
      await conn.query('create table #v (v varchar(20) null)');
      await conn.query('insert #v values (?)', ['café']);
      expect((await conn.query('select v from #v where v = ?', ['café'])).rows).toEqual([
        { v: 'café' },
      ]);
      // A varchar column on the iso_1 server can't hold 中: the server refuses it.
      const error = await rejection(conn.query('insert #v values (?)', ['中']));
      expect(error).toBeInstanceOf(ServerError);
      expect((await conn.query('select count(*) as n from #v')).rows).toEqual([{ n: 1 }]);
    }
  });

  it('an iso_1 session: what iso_1 holds as varchar in iso_1, the rest as UTF-16', async () => {
    const conn = await connection('iso_1');
    expect(conn.charset).toBe('iso_1');
    expect(await selectRow(conn, 'select ? as a, ? as b', ['café', 'a中😀'])).toEqual({
      a: 'café',
      b: 'a中😀',
    });
  });

  it('values up to 1 MB: strings and buffers, either side of the 16 384-byte LONGCHAR cap', async () => {
    const conn = await connection();
    const server = await serverCharset(conn);
    const sizes = [255, 256, 16_384, 16_385, 1_048_576];
    for (const size of sizes) {
      const ascii = `${'x'.repeat(size - 1)}é`;
      const wide = `${'中'.repeat(size / 2 - 1)}é`;
      const bytes = randomBytes(size);
      const row = await selectRow(
        conn,
        'select ? as a, datalength(?) as al, ? as w, ? as b, datalength(?) as bl',
        [ascii, ascii, wide, bytes, bytes],
      );
      expect(row.a === ascii, `a ${size}`).toBe(true);
      // é is a byte in iso_1, two in utf8: the server holds it in its own charset.
      expect(row.al).toBe(server === 'utf8' ? size + 1 : size);
      expect(row.w === wide, `w ${size}`).toBe(true);
      expect(Buffer.compare(row.b as Buffer, bytes), `b ${size}`).toBe(0);
      expect(row.bl).toBe(size);
    }
    // Into text and image columns, and back. 15.7's default heap memory per
    // user takes some 400 KB into a unitext column, not 1 MB ("insufficient heap memory").
    await conn.query('create table #lob (id int, t text null, u unitext null, i image null)');
    const text = `${'é'.repeat(300_000)}${'abc'.repeat(250_000)}`;
    const unicode = '中😀'.repeat(50_000);
    const image = randomBytes(1_048_576);
    await conn.query('insert #lob values (1, ?, ?, ?)', [text, unicode, image]);
    const { rows } = await conn.query(
      'select t, u, i, datalength(i) as il, char_length(t) as tl from #lob',
    );
    const [row] = rows as [Record<string, unknown>];
    expect(row.t === text).toBe(true);
    expect(row.u === unicode).toBe(true);
    expect(Buffer.compare(row.i as Buffer, image)).toBe(0);
    expect(row.il).toBe(image.length);
  });

  it('1000 parameters, and 5000 (PARAMFMT2)', async () => {
    const conn = await connection();
    for (const count of [1000, 5000]) {
      // Grouped: one expression of thousands of terms runs out of stack
      // (15.7 at 1000, 16.0 past that), which has nothing to do with the
      // parameters.
      const groups: string[] = [];
      for (let i = 0; i < count; i += 100) {
        groups.push(
          `select @s = @s + ${Array.from({ length: Math.min(100, count - i) }, () => '?').join(' + ')}`,
        );
      }
      const values = Array.from({ length: count }, (_, i) => i + 1);
      const result = await conn.query(
        `declare @s int select @s = 0 ${groups.join(' ')} select @s as s`,
        values,
      );
      expect(result.resultSets.at(-1)?.rows).toEqual([{ s: (count * (count + 1)) / 2 }]);
    }
  });

  it(':name parameters, used twice; the batch keeps its own @p1', async () => {
    const conn = await connection();
    expect(await selectRow(conn, 'select :a + :a as v, :b as b', { a: 20, b: 'x' })).toEqual({
      v: 40,
      b: 'x',
    });
    // The batch's own @p1 makes the parameters @p_1... (D36).
    expect(
      await selectRow(conn, 'declare @p1 int select @p1 = 5 select @p1 + ? as v', [10]),
    ).toEqual({ v: 15 });
  });

  it('the sql tag', async () => {
    const conn = await connection();
    const id = 7;
    const name = "O'Brien";
    expect(
      await selectRow(
        conn,
        ...(() => {
          const statement = sql`select ${id} as id, ${name} as name, ${{ type: sql.Decimal(10, 2), value: '1.5' }} as price`;
          return [statement.sql, statement.params] as const;
        })(),
      ),
    ).toEqual({ id: 7, name, price: '1.50' });
    const result = await conn.query(sql`select ${id} as id`);
    expect(result.rows).toEqual([{ id: 7 }]);
  });

  it('parameters work around statements: if, a variable, several statements', async () => {
    const conn = await connection();
    const result = await conn.query(
      "declare @x int select @x = ? * 2 if ? = 1 select @x as x, 'one' as w else select @x as x, 'other' as w select ? as again",
      [21, 1, 'z'],
    );
    expect(result.resultSets.map((s) => s.rows)).toEqual([[{ x: 42, w: 'one' }], [{ again: 'z' }]]);
  });

  it('a server error in a parameterised batch rejects with what ran; the connection stays usable', async () => {
    const conn = await connection();
    const error = await rejection(
      conn.query('select ? as a select convert(int, ?) as b', [1, 'not a number']),
    );
    expect(error).toBeInstanceOf(ServerError);
    // The failed statement's result set came, empty, before its error.
    expect((error as ServerError).partial?.resultSets.map((s) => s.rows)).toEqual([[{ a: 1 }], []]);
    expect(conn.state).toBe('ready');
    expect(await selectRow(conn, 'select ? as v', [2])).toEqual({ v: 2 });
  });

  it('a value that cannot be sent rejects with EPARAM, nothing sent', async () => {
    const conn = await connection();
    const error = await rejection(
      conn.query('select ?, ?', [1, { type: sql.TinyInt, value: 300 }]),
    );
    expect(error).toBeInstanceOf(AseError);
    expect(error).toMatchObject({ code: 'EPARAM' });
    expect(error.message).toMatch(/^parameter \?2: /);
    // An output parameter: 16.0 would read its NULL as 0 (03 §2.2).
    const output = await rejection(
      conn.query('select ? as v', [{ type: sql.Int, value: null, output: true }]),
    );
    expect(output).toMatchObject({ code: 'EPARAM' });
    expect(await selectRow(conn, 'select ? as v', [3])).toEqual({ v: 3 });
  });

  it('reads a row of several big LOBs back in about the time its bytes take (#90)', async () => {
    const conn = await connection();
    await conn.query(
      'create table #lobs (id int, a text null, b text null, c image null, d image null)',
    );
    const size = 2 * 2 ** 20;
    const a = 'a'.repeat(size);
    const b = 'b'.repeat(size);
    const c = randomBytes(size);
    const d = randomBytes(size);
    // A column at a time: all four in one batch is more than ASE 15.7's procedure cache takes.
    await conn.query('insert #lobs (id, a) values (1, ?)', [{ type: sql.Text, value: a }]);
    await conn.query('update #lobs set b = ?', [{ type: sql.Text, value: b }]);
    await conn.query('update #lobs set c = ?', [{ type: sql.Image, value: c }]);
    await conn.query('update #lobs set d = ?', [{ type: sql.Image, value: d }]);
    const started = performance.now();
    const { rows } = await conn.query('select id, a, b, c, d from #lobs');
    // Decoded again for every 2 KiB packet, this took about 8 s; once, well under 1 s.
    expect(performance.now() - started).toBeLessThan(4000);
    // Compared by hand: a deep equality of megabytes takes seconds.
    const [row] = rows as { id: number; a: string; b: string; c: Buffer; d: Buffer }[];
    expect(rows).toHaveLength(1);
    expect(row?.id).toBe(1);
    expect(row?.a === a && row.b === b).toBe(true);
    expect(c.equals(row?.c ?? Buffer.alloc(0)) && d.equals(row?.d ?? Buffer.alloc(0))).toBe(true);
  });
});
