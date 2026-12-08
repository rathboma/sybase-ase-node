// The core value decoders against the live server (docs/protocol/02
// §3.2-3.10): a literal and a NULL of every core type, as ASE sends them
// to a utf8 client and the default type mapping decodes them, and all 300
// datetime ticks against ASE's own milliseconds.

import { afterEach, expect, it } from 'vitest';
import { resolveConfig } from '../../src/config.ts';
import type { Token } from '../../src/protocol/tokens/decoders.ts';
import type { RowFormatToken } from '../../src/protocol/tokens/rowfmt.ts';
import { openSession } from '../../src/session/open.ts';
import type { Session } from '../../src/session/session.ts';
import { DataType } from '../../src/types/datatypes.ts';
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

interface Result {
  dataTypes: number[];
  rows: (readonly Value[])[];
}

/** The datatypes and rows of the last result set of `sql`. */
async function select(s: Session, sql: string): Promise<Result> {
  const { tokens } = await s.runSql(sql);
  const isFormat = (t: Token): t is RowFormatToken => t.type === 'ROWFMT' || t.type === 'ROWFMT2';
  const start = tokens.findLastIndex(isFormat);
  const format = tokens[start];
  if (format === undefined || !isFormat(format)) throw new Error(`no result set from ${sql}`);
  return {
    dataTypes: format.columns.map((c) => c.dataType),
    rows: tokens.slice(start).flatMap((t) => (t.type === 'ROW' ? [t.values] : [])),
  };
}

const CHARACTER: ReadonlySet<number> = new Set([DataType.CHAR, DataType.VARCHAR]);

async function clientCharsetExpands(s: Session): Promise<boolean> {
  const { rows } = await select(s, 'select @@client_csexpansion');
  return Number(rows[0]?.[0]) > 1;
}

/** A literal of a type, its value, and the datatypes ASE sends it and a NULL of it as. */
const CASES: [type: string, literal: string, value: Value, dataTypes: [number, number]][] = [
  ['tinyint', '255', 255, [DataType.INT1, DataType.INTN]],
  ['smallint', '-32768', -32768, [DataType.INT2, DataType.INTN]],
  ['int', '-2147483648', -2147483648, [DataType.INT4, DataType.INTN]],
  ['bigint', '-9223372036854775808', -(2n ** 63n), [DataType.INT8, DataType.INTN]],
  ['real', '1.5', 1.5, [DataType.FLT4, DataType.FLTN]],
  ['float', '-2.25e100', -2.25e100, [DataType.FLT8, DataType.FLTN]],
  ['money', '-922337203685477.5808', '-922337203685477.5808', [DataType.MONEY, DataType.MONEYN]],
  ['money', '123456.7891', '123456.7891', [DataType.MONEY, DataType.MONEYN]],
  ['smallmoney', '-214748.3648', '-214748.3648', [DataType.SHORTMONEY, DataType.MONEYN]],
  [
    'datetime',
    "'2026-10-12 13:14:15.996'",
    '2026-10-12 13:14:15.996',
    [DataType.DATETIME, DataType.DATETIMN],
  ],
  ['datetime', "'1753-01-01'", '1753-01-01 00:00:00.000', [DataType.DATETIME, DataType.DATETIMN]],
  [
    'smalldatetime',
    "'2079-06-06 23:59'",
    '2079-06-06 23:59:00',
    [DataType.SHORTDATE, DataType.DATETIMN],
  ],
  [
    'numeric(38,10)',
    '-1234567890123456789012345678.0123456789',
    '-1234567890123456789012345678.0123456789',
    [DataType.NUMN, DataType.NUMN],
  ],
  ['numeric(38,38)', '1e-38', `0.${'0'.repeat(37)}1`, [DataType.NUMN, DataType.NUMN]],
  ['decimal(5,2)', '-0.01', '-0.01', [DataType.DECN, DataType.DECN]],
  ['char(5)', "'ab'", 'ab   ', [DataType.CHAR, DataType.CHAR]],
  ['varchar(10)', "'café'", 'café', [DataType.VARCHAR, DataType.VARCHAR]],
  ['binary(4)', '0x01', Buffer.from('01000000', 'hex'), [DataType.BINARY, DataType.BINARY]],
  [
    'varbinary(8)',
    '0xdeadbeef',
    Buffer.from('deadbeef', 'hex'),
    [DataType.VARBINARY, DataType.VARBINARY],
  ],
];

describeIntegration('core values', () => {
  it.each(CASES)('%s %s, and a NULL', async (type, literal, value, dataTypes) => {
    const s = await session();
    const { dataTypes: sent, rows } = await select(
      s,
      `select convert(${type}, ${literal}) as v, convert(${type}, null) as n`,
    );
    expect(rows).toEqual([[value, null]]);
    // When the client charset can take more bytes per character than the
    // server's (utf8 on an iso_1 server, not on a utf8 one), char and
    // varchar come as LONGCHAR (02 §0.10, §5.2).
    const expands = await clientCharsetExpands(s);
    expect(sent).toEqual(
      dataTypes.map((d) => (expands && CHARACTER.has(d) ? DataType.LONGCHAR : d)),
    );
  });

  it('decodes bit 0 and 1', async () => {
    const s = await session();
    const { dataTypes, rows } = await select(s, 'select convert(bit, 1), convert(bit, 0)');
    expect(dataTypes).toEqual([DataType.BIT, DataType.BIT]);
    expect(rows).toEqual([[true, false]]);
  });

  it("gives '' back as ' ' (02 §3.9)", async () => {
    const s = await session();
    const { rows } = await select(s, "select convert(varchar(10), '') as e");
    expect(rows).toEqual([[' ']]);
  });

  it('gives a computed NULL text, unitext and image back as null, and a computed empty text as one space (02 §3.12)', async () => {
    const s = await session();
    await s.runSql(
      "create table #lob (id int, t text null, i image null)\ninsert #lob values (1, 'x', 0x01)",
    );
    // ASE sends these with the all-ff dummy pointer and no data.
    const computed = await select(
      s,
      'select convert(text, null), convert(image, null), convert(unitext, null)',
    );
    expect(computed.rows).toEqual([[null, null, null]]);
    const unmatched = await select(
      s,
      'select case when id = 2 then t end, case when id = 2 then i end from #lob',
    );
    expect(unmatched.rows).toEqual([[null, null]]);
    const empty = await select(s, "select convert(text, '')");
    expect(empty.rows).toEqual([[' ']]);
  });

  it('decodes all 300 ticks of a second to the milliseconds ASE reports', async () => {
    // Milliseconds 0-998 cover every tick; 999 rounds to the next second.
    const s = await session();
    const { rows } = await select(
      s,
      `create table #ms (dt datetime)
       declare @i int
       select @i = 0
       while @i < 999
       begin
         insert #ms values (dateadd(ms, @i, '2026-01-01'))
         select @i = @i + 1
       end
       select distinct dt, datepart(ms, dt) as ms from #ms order by dt`,
    );
    expect(rows).toHaveLength(300);
    for (const [dt, ms] of rows) {
      expect(dt).toBe(`2026-01-01 00:00:00.${String(ms).padStart(3, '0')}`);
    }
  });
});
