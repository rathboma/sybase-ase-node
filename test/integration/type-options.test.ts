// The type options (`types`, src/types/type-options.ts, D33) against the
// live server: the same query under each option returns the documented
// representations, set on the connection or per request. In string mode,
// the default, bigdatetime and bigtime keep their six fractional digits.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Connection, connect } from '../../src/connection.ts';
import type { TypeOptions } from '../../src/types/type-options.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;

const open: Connection[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

async function connection(types?: TypeOptions): Promise<Connection> {
  const conn = await connect({
    host,
    port,
    user,
    password,
    database,
    rowMode: 'array',
    ...(types && { types }),
  });
  open.push(conn);
  return conn;
}

// Literals arrive as the fixed types (INT8, MONEY, DATETIME...), a
// nullable column's values as the "N" ones (INTN, MONEYN, DATETIMN...).
const LITERALS = `select
  convert(bigint, -9223372036854775808),
  convert(unsigned bigint, 18446744073709551615),
  convert(numeric(38,10), -1234567890123456789012345678.0123456789),
  convert(decimal(5,2), -0.01),
  convert(money, -922337203685477.5808),
  convert(smallmoney, 214748.3647),
  convert(datetime, '2026-10-12 13:14:15.996'),
  convert(smalldatetime, '2079-06-06 23:59'),
  convert(date, '0001-01-01'),
  convert(time, '23:59:59.996'),
  convert(bigdatetime, '2026-10-12 13:14:15.123456'),
  convert(bigtime, '13:14:15.000001'),
  convert(bigint, null),
  convert(money, null),
  convert(bigdatetime, null)`;

const COLUMNS = `
  create table #n (bi bigint null, ubi unsigned bigint null, m money null,
                   dt datetime null, d date null, t time null)
  insert #n values (9007199254740993, 9007199254740993, 0.0001,
                    '1753-01-01', '9999-12-31', '00:00:00')
  select * from #n`;

/** What LITERALS and COLUMNS return under each option set. */
interface Expected {
  literals: unknown[];
  columns: unknown[];
}

const DEFAULTS: Expected = {
  literals: [
    -(2n ** 63n),
    2n ** 64n - 1n,
    '-1234567890123456789012345678.0123456789',
    '-0.01',
    '-922337203685477.5808',
    '214748.3647',
    '2026-10-12 13:14:15.996',
    '2079-06-06 23:59:00',
    '0001-01-01',
    '23:59:59.996',
    '2026-10-12 13:14:15.123456',
    '13:14:15.000001',
    null,
    null,
    null,
  ],
  columns: [
    9007199254740993n,
    9007199254740993n,
    '0.0001',
    '1753-01-01 00:00:00.000',
    '9999-12-31',
    '00:00:00.000',
  ],
};

/** `DEFAULTS` with the values at `at` (literals, then columns) replaced. */
function changed(at: Record<number, unknown>): Expected {
  const all = [...DEFAULTS.literals, ...DEFAULTS.columns];
  for (const [index, value] of Object.entries(at)) all[Number(index)] = value;
  return {
    literals: all.slice(0, DEFAULTS.literals.length),
    columns: all.slice(DEFAULTS.literals.length),
  };
}

/** Where the values of each kind are in literals + columns. */
const L = DEFAULTS.literals.length;

const UTC_DATES = {
  6: new Date('2026-10-12T13:14:15.996Z'),
  7: new Date('2079-06-06T23:59:00.000Z'),
  8: new Date('0001-01-01T00:00:00.000Z'),
  9: new Date('1900-01-01T23:59:59.996Z'),
  10: new Date('2026-10-12T13:14:15.123Z'),
  11: new Date('1900-01-01T13:14:15.000Z'),
  [L + 3]: new Date('1753-01-01T00:00:00.000Z'),
  [L + 4]: new Date('9999-12-31T00:00:00.000Z'),
  [L + 5]: new Date('1900-01-01T00:00:00.000Z'),
};

const CASES: [name: string, types: TypeOptions, expected: () => Expected][] = [
  ['the defaults', {}, () => DEFAULTS],
  [
    'bigint: string',
    { bigint: 'string' },
    () =>
      changed({
        0: '-9223372036854775808',
        1: '18446744073709551615',
        [L]: '9007199254740993',
        [L + 1]: '9007199254740993',
      }),
  ],
  [
    'bigint: number',
    { bigint: 'number' },
    // 2^53 + 1 has no double: the nearest is 2^53.
    () => changed({ 0: -(2 ** 63), 1: 2 ** 64, [L]: 2 ** 53, [L + 1]: 2 ** 53 }),
  ],
  [
    'decimal: number',
    { decimal: 'number' },
    () =>
      changed({
        2: -1.2345678901234569e27,
        3: -0.01,
        4: -922337203685477.6,
        5: 214748.3647,
        [L + 2]: 0.0001,
      }),
  ],
  ['dateTime: date', { dateTime: 'date' }, () => changed(UTC_DATES)],
  [
    'dateTime: date, timeZone: utc',
    { dateTime: 'date', timeZone: 'utc' },
    () => changed(UTC_DATES),
  ],
  ['timeZone: local alone', { timeZone: 'local' }, () => DEFAULTS],
];

async function run(conn: Connection, types?: TypeOptions): Promise<Expected> {
  const options = types === undefined ? undefined : { types };
  const literals = await conn.query<unknown[]>(LITERALS, [], options);
  const columns = await conn.query<unknown[]>(COLUMNS, [], options);
  return { literals: literals.rows[0] ?? [], columns: columns.rows[0] ?? [] };
}

describeIntegration('type options', () => {
  it.each(CASES)('%s, set on the connection', async (_, types, expected) => {
    expect(await run(await connection(types))).toEqual(expected());
  });

  it.each(CASES)("%s, set on a request over the connection's", async (_, types, expected) => {
    // A connection whose choices are all different: the request's win.
    const conn = await connection({ bigint: 'number', decimal: 'number', dateTime: 'date' });
    const own = { bigint: 'bigint', decimal: 'string', dateTime: 'string', ...types } as const;
    expect(await run(conn, own)).toEqual(expected());
  });

  describe('timeZone: local', () => {
    let saved: string | undefined;
    beforeAll(() => {
      saved = process.env.TZ;
      process.env.TZ = 'America/New_York';
    });
    afterAll(() => {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    });

    it('the wall-clock times in local fields', async () => {
      const conn = await connection({ dateTime: 'date', timeZone: 'local' });
      // ISO date-times without an offset parse as local time.
      expect(await run(conn)).toEqual(
        changed({
          6: new Date('2026-10-12T13:14:15.996'),
          7: new Date('2079-06-06T23:59:00.000'),
          8: new Date('0001-01-01T00:00:00.000'),
          9: new Date('1900-01-01T23:59:59.996'),
          10: new Date('2026-10-12T13:14:15.123'),
          11: new Date('1900-01-01T13:14:15.000'),
          [L + 3]: new Date('1753-01-01T00:00:00.000'),
          [L + 4]: new Date('9999-12-31T00:00:00.000'),
          [L + 5]: new Date('1900-01-01T00:00:00.000'),
        }),
      );
      const [now] = (await conn.query<unknown[]>("select convert(datetime, '2026-07-01 09:30')"))
        .rows[0] as [Date];
      expect([now.getHours(), now.getMinutes(), now.toISOString()]).toEqual([
        9,
        30,
        '2026-07-01T13:30:00.000Z',
      ]);
    });
  });
});
