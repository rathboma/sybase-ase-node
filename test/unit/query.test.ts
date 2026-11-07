// `conn.query()` (docs/research/ecosystem.md §4.3, docs/protocol/03 §2, §5,
// §6): against a scripted server, and against responses replayed from the
// isql, jConnect and jTDS captures (big-endian for jConnect).

import { describe, expect, expectTypeOf, it } from 'vitest';
import { type ConnectOptions, resolveConfig } from '../../src/config.ts';
import { Connection, connect } from '../../src/connection.ts';
import { ServerError, type ServerMessage } from '../../src/errors.ts';
import type { ByteOrder } from '../../src/protocol/bytes/byte-reader.ts';
import { PacketType } from '../../src/protocol/packet.ts';
import { DoneStatus, TranState } from '../../src/protocol/tokens/done.ts';
import { EnvChangeType } from '../../src/protocol/tokens/envchange.ts';
import { TokenCode } from '../../src/protocol/tokens/index.ts';
import { LoginStatus } from '../../src/protocol/tokens/loginack.ts';
import type { QueryResult, Row } from '../../src/result.ts';
import { openSession, type Session } from '../../src/session/session.ts';
import type { TypeOptions } from '../../src/types/type-options.ts';
import { type Capture, loadCapture } from '../helpers/captures.ts';
import { type ClientMessage, FakeServer, serverMessage } from '../helpers/fake-server.ts';
import {
  doneBytes,
  eedBytes,
  envChangeBytes,
  loginAckBytes,
  type ResultColumn,
  returnStatusBytes,
  rowBytes,
  rowFmt2Bytes,
} from '../helpers/tokens.ts';

const { MORE, COUNT, ERROR, INXACT, PROC, EVENT } = DoneStatus;

/** The SQL of a plain LANGUAGE request (status 0), or `undefined` for any other message. */
function sqlOf(
  { payload }: ClientMessage | { payload: Buffer },
  order: ByteOrder = 'le',
): string | undefined {
  if (payload[0] !== TokenCode.LANGUAGE || payload[5] !== 0) return undefined;
  const length = order === 'le' ? payload.readUInt32LE(1) : payload.readUInt32BE(1);
  return payload.subarray(6, 5 + length).toString('utf8');
}

/**
 * A server that logs in, answers the setup batch with a DONE and the
 * logout with a DONE and a close, and every other request as `answer`
 * says: tokens for one response, or `null` to keep quiet.
 */
function scripted(answer: (sql: string) => Buffer[] | null): FakeServer {
  return new FakeServer((message, index) => {
    if (message.type === PacketType.LOGIN) {
      return {
        packets: serverMessage([
          envChangeBytes('le', EnvChangeType.CHARSET, 'utf8', 'iso_1'),
          envChangeBytes('le', EnvChangeType.DATABASE, 'master', 'master'),
          envChangeBytes('le', EnvChangeType.PACKET_SIZE, '2048'),
          loginAckBytes('le', LoginStatus.SUCCEED),
          doneBytes('le', 0, 17),
        ]),
      };
    }
    if (message.payload[0] === TokenCode.LOGOUT) {
      return {
        packets: serverMessage([
          eedBytes('le', { number: 1, severity: 10, message: 'bye' }),
          doneBytes('le'),
        ]),
        close: true,
      };
    }
    if (index === 1) return { packets: serverMessage([doneBytes('le')]) };
    const tokens = answer(sqlOf(message) ?? '');
    return tokens === null ? undefined : { packets: serverMessage(tokens, 2048) };
  });
}

function open(server: FakeServer, rowMode?: 'object' | 'array'): Promise<Connection> {
  return connect({ host: 'fake', user: 'u', socket: server.socket, ...(rowMode && { rowMode }) });
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

const A: ResultColumn[] = [{ name: 'a', type: 'int' }];
const S: ResultColumn[] = [{ name: 's', type: 'varchar' }];

function selectA(value: number, status = 0): Buffer[] {
  return [rowFmt2Bytes('le', A), rowBytes('le', A, [value]), doneBytes('le', status | COUNT, 1)];
}

describe('query()', () => {
  it('sends one LANGUAGE request and resolves with its results', async () => {
    const server = scripted(() => [
      ...selectA(1, MORE),
      eedBytes('le', { number: 0, severity: 10, message: 'hi', sqlState: '', line: 1 }),
      doneBytes('le', MORE),
      rowFmt2Bytes('le', S),
      rowBytes('le', S, ['x']),
      rowBytes('le', S, ['y']),
      doneBytes('le', COUNT, 2),
    ]);
    const conn = await open(server);
    const result = await conn.query("select 1 as a print 'hi' select s from t");
    expect(sqlOf(server.received[2] as ClientMessage)).toBe(
      "select 1 as a print 'hi' select s from t",
    );
    expect(result.resultSets.map((s) => s.rows)).toEqual([[{ a: 1 }], [{ s: 'x' }, { s: 'y' }]]);
    expect(result.rows).toEqual([{ a: 1 }]);
    expect(result.resultSets[1]?.columns[0]).toMatchObject({ name: 's', type: 'varchar' });
    expect(result.rowCounts).toEqual([1, 2]);
    expect(result.messages).toEqual([
      { number: 0, severity: 10, state: 1, message: 'hi', server: 'DB_TEST', line: 1 },
    ]);
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it('sends the SQL in the session charset (utf8)', async () => {
    const server = scripted(() => [doneBytes('le')]);
    const conn = await open(server);
    await conn.query("print 'é中'");
    expect(server.received[2]?.payload.subarray(6).toString('utf8')).toBe("print 'é中'");
    await conn.close();
  });

  it('a statement without rows: no result set, maybe a count', async () => {
    const conn = await open(scripted(() => [doneBytes('le', COUNT, 3)]));
    expect(await conn.query('update t set a = 1')).toEqual({
      resultSets: [],
      rows: [],
      rowCounts: [3],
      messages: [],
    });
    await conn.close();
  });

  it('rowMode from the connection, overridden per query', async () => {
    const conn = await open(
      scripted(() => selectA(1)),
      'array',
    );
    expect((await conn.query('select 1 as a')).rows).toEqual([[1]]);
    expect((await conn.query('select 1 as a', undefined, { rowMode: 'object' })).rows).toEqual([
      { a: 1 },
    ]);
    await conn.close();
  });

  it('types array rows as unknown[] when the options ask for them', async () => {
    const conn = await open(scripted(() => selectA(1)));
    const arrays = await conn.query('select 1 as a', undefined, { rowMode: 'array' });
    expectTypeOf(arrays.rows).toEqualTypeOf<unknown[][]>();
    expect(arrays.rows).toEqual([[1]]);
    const objects = await conn.query('select 1 as a', [], { rowMode: 'object' });
    expectTypeOf(objects.rows).toEqualTypeOf<Record<string, unknown>[]>();
    expectTypeOf(conn.query<{ a: number }>('select 1 as a')).resolves.toEqualTypeOf<
      QueryResult<{ a: number }>
    >();
    await conn.close();
  });

  it('a batch ending in exec: DONEINPROC counts, the return status, the final DONEPROC', async () => {
    const conn = await open(
      scripted(() => [
        rowFmt2Bytes('le', A),
        rowBytes('le', A, [1]),
        doneBytes('le', MORE | COUNT | EVENT, 1, { code: TokenCode.DONEINPROC }),
        doneBytes('le', MORE | COUNT | EVENT, 2, { code: TokenCode.DONEINPROC }),
        returnStatusBytes('le', 7),
        // The batch's last statement was the exec, so a DONEPROC ends it (03 §5.6).
        doneBytes('le', PROC, 2, { code: TokenCode.DONEPROC }),
      ]),
    );
    const result = await conn.query('exec p');
    expect(result.rows).toEqual([{ a: 1 }]);
    expect(result.rowCounts).toEqual([1, 2]);
    expect(result.returnStatus).toBe(7);
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it('runs queries one at a time, in order', async () => {
    let held: string | undefined;
    const server = scripted((sql) => {
      if (held === undefined) {
        held = sql;
        return null;
      }
      return selectA(Number(sql.slice(-1)));
    });
    const conn = await open(server);
    const first = conn.query('select 1');
    const second = conn.query('select 2');
    const third = conn.query('select 3');
    while (held === undefined) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(conn.state).toBe('busy');
    // Only the first has gone out.
    expect(server.received).toHaveLength(3);
    server.send(serverMessage(selectA(1)));
    expect((await first).rows).toEqual([{ a: 1 }]);
    expect((await second).rows).toEqual([{ a: 2 }]);
    expect((await third).rows).toEqual([{ a: 3 }]);
    expect(server.received.slice(2).map((m) => sqlOf(m))).toEqual([
      'select 1',
      'select 2',
      'select 3',
    ]);
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it('a server error rejects once the response is in, with partial results; the next query works', async () => {
    const server = scripted((sql) =>
      sql === 'bad'
        ? [
            ...selectA(1, MORE),
            eedBytes('le', { number: 50000, severity: 16, message: 'boom', sqlState: '' }),
            doneBytes('le', MORE | ERROR),
            ...selectA(2),
          ]
        : selectA(3),
    );
    const conn = await open(server);
    const error = await rejection(conn.query('bad'));
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ code: 'ESERVER', number: 50000, message: 'boom' });
    const { partial, messages } = error as ServerError;
    expect(partial?.resultSets.map((s) => s.rows)).toEqual([[{ a: 1 }], [{ a: 2 }]]);
    expect(partial?.rowCounts).toEqual([1, 1]);
    expect(messages.map((m) => m.number)).toEqual([50000]);
    expect(conn.state).toBe('ready');
    expect((await conn.query('good')).rows).toEqual([{ a: 3 }]);
    await conn.close();
  });

  it('tracks the database (ENVCHANGE) and the transaction (DONE_INXACT)', async () => {
    const conn = await open(
      scripted((sql) => {
        if (sql === 'use tempdb') {
          return [
            envChangeBytes('le', EnvChangeType.DATABASE, 'tempdb', 'master'),
            eedBytes('le', {
              number: 5701,
              severity: 10,
              message: "Changed database context to 'tempdb'.",
            }),
            doneBytes('le'),
          ];
        }
        if (sql === 'begin tran') {
          return [doneBytes('le', INXACT, 0, { tranState: TranState.IN_PROGRESS })];
        }
        return [doneBytes('le')];
      }),
    );
    expect(conn.database).toBe('master');
    const result = await conn.query('use tempdb');
    expect(conn.database).toBe('tempdb');
    expect(result.messages.map((m) => m.number)).toEqual([5701]);
    expect(conn.inTransaction).toBe(false);
    await conn.query('begin tran');
    expect(conn.inTransaction).toBe(true);
    await conn.query('commit');
    expect(conn.inTransaction).toBe(false);
    await conn.close();
  });

  it("emits 'message' for the messages of requests it makes itself (the logout), not a query's", async () => {
    const conn = await open(
      scripted(() => [
        eedBytes('le', { number: 0, severity: 10, message: 'x', sqlState: '' }),
        doneBytes('le'),
      ]),
    );
    const heard: ServerMessage[] = [];
    conn.on('message', (message) => heard.push(message));
    expect((await conn.query("print 'x'")).messages.map((m) => m.message)).toEqual(['x']);
    expect(heard).toEqual([]);
    await conn.close();
    expect(heard.map((m) => m.message)).toEqual(['bye']);
  });

  it('rejects with ECLOSED when the connection closes during or before the query', async () => {
    const server = scripted(() => null);
    const conn = await open(server);
    const pending = conn.query('waitfor delay "01:00:00"');
    while (server.received.length < 3) await new Promise((resolve) => setImmediate(resolve));
    server.send([], true);
    expect(await rejection(pending)).toMatchObject({ code: 'ECLOSED' });
    expect(await rejection(conn.query('select 1'))).toMatchObject({ code: 'ECLOSED' });
  });

  it('refuses parameters, a non-string SQL and an unknown row mode', async () => {
    const server = scripted(() => [doneBytes('le')]);
    const conn = await open(server);
    expect(await rejection(conn.query('select ?', [1] as never))).toBeInstanceOf(TypeError);
    expect(await rejection(conn.query('select ?', { a: 1 } as never))).toBeInstanceOf(TypeError);
    expect(await rejection(conn.query(1 as never))).toBeInstanceOf(TypeError);
    expect(
      await rejection(conn.query('select 1', undefined, { rowMode: 'map' as never })),
    ).toBeInstanceOf(RangeError);
    // Nothing went out.
    expect(server.received).toHaveLength(2);
    // No parameters at all is fine.
    expect((await conn.query('select 1', [])).messages).toEqual([]);
    await conn.close();
  });
});

// ---------------------------------------------------------------------------
// Capture replay: the client's requests were the same SQL, so the server's
// answers to them are the answers to ours.

/**
 * A connection over `capture`'s login response, in its byte order. A plain
 * LANGUAGE request whose text matches one the client sent gets the
 * captured response to it; the setup batch gets a DONE.
 */
async function replay(
  file: string,
  options: Partial<ConnectOptions> = {},
): Promise<{ conn: Connection; session: Session; capture: Capture }> {
  const capture = loadCapture(file);
  const order = capture.byteOrder;
  const { c2s, s2c } = capture.messages;
  const packets = (index: number): Buffer[] => (s2c[index]?.packets ?? []).map((p) => p.bytes);
  const server = new FakeServer((message, index) => {
    if (message.type === PacketType.LOGIN) return { packets: packets(0) };
    if (message.payload[0] === TokenCode.LOGOUT) {
      return { packets: serverMessage([doneBytes(order)]), close: true };
    }
    const sql = sqlOf(message, order);
    const at = c2s.findIndex((m) => sql !== undefined && sqlOf(m, order) === sql);
    if (at > 0) return { packets: packets(at) };
    if (index === 1) return { packets: serverMessage([doneBytes(order)]) };
    throw new Error(`${file}: no captured response to ${JSON.stringify(sql)}`);
  });
  const config = resolveConfig({ host: 'fake', user: 'u', socket: server.socket, ...options });
  const session = await openSession({ ...config, byteOrder: order });
  return { conn: new Connection(session), session, capture };
}

const CLIENTS = ['isql', 'jconnect', 'jtds'];

/** isql ends each batch with the newline before its `go`. */
function eol(client: string): string {
  return client === 'isql' ? '\n' : '';
}

describe('capture replay', () => {
  // getdate() when each capture was made: checked by hand against the
  // bytes (days since 1900, then 1/300 s ticks; isql's is day 46305,
  // 23765580 ticks).
  it.each([
    ['isql', "select 1 as one, 'abc' as s, getdate() as d\n", '2026-10-12 22:00:18.600'],
    ['jconnect', "select 1 as one, 'abc' as s, getdate() as d", '2026-10-12 21:59:35.806'],
    ['jtds', "select 1 as one, 'abc' as s, getdate() as d", '2026-10-12 21:59:16.333'],
  ])('%s/select1', async (client, sql, now) => {
    const { conn } = await replay(`${client}/select1`);
    const result = await conn.query(sql);
    expect(result.resultSets).toHaveLength(1);
    expect(result.resultSets[0]?.columns.map((c) => [c.name, c.type])).toEqual([
      ['one', 'int'],
      ['s', 'varchar'],
      ['d', 'datetime'],
    ]);
    expect(result.rows).toEqual([{ one: 1, s: 'abc', d: now }]);
    // A request can ask for a Date.
    const dated = await conn.query(sql, [], { types: { dateTime: 'date' } });
    expect(dated.rows).toEqual([{ one: 1, s: 'abc', d: new Date(`${now.replace(' ', 'T')}Z`) }]);
    expect(result.rowCounts).toEqual([1]);
    expect(result.messages).toEqual([]);
    await conn.close();
  });

  it.each(CLIENTS)('%s/multi', async (client) => {
    const { conn } = await replay(`${client}/multi`);
    const result = await conn.query(
      `select 1 as a select 'two' as b, 3 as c print 'hello from print' select name from sysdatabases where dbid < 3${eol(client)}`,
    );
    expect(result.resultSets.map((s) => s.rows)).toEqual([
      [{ a: 1 }],
      [{ b: 'two', c: 3 }],
      [{ name: 'master' }, { name: 'tempdb' }],
    ]);
    expect(result.rowCounts).toEqual([1, 1, 2]);
    // jTDS asks for INFO tokens, where informational messages have class 0 (03 §6.2).
    expect(result.messages).toEqual([
      expect.objectContaining({
        number: 0,
        severity: client === 'jtds' ? 0 : 10,
        message: 'hello from print',
      }),
    ]);
    await conn.close();
  });

  it.each(CLIENTS)('%s/error', async (client) => {
    const { conn } = await replay(`${client}/error`);
    const error = await rejection(conn.query(`select * from no_such_table${eol(client)}`));
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ code: 'ESERVER', number: 208, severity: 16 });
    expect(error.message).toMatch(/^no_such_table not found/);
    expect((error as ServerError).partial).toMatchObject({ resultSets: [], rowCounts: [] });
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it.each(CLIENTS)('%s/dml', async (client) => {
    const { conn } = await replay(`${client}/dml`);
    const create = `create table #t (id int primary key, v varchar(20) null)${eol(client)}`;
    expect(await conn.query(create)).toEqual({
      resultSets: [],
      rows: [],
      rowCounts: [],
      messages: [],
    });
    const update = `update #t set v = 'x' where id > 0${eol(client)}`;
    expect((await conn.query(update)).rowCounts).toEqual([2]);
    const select = await conn.query(`select * from #t order by id${eol(client)}`, undefined, {
      rowMode: 'array',
    });
    expect(select.resultSets[0]?.columns.map((c) => [c.name, c.type, c.nullable])).toEqual([
      ['id', 'int', false],
      ['v', 'varchar', true],
    ]);
    expect(select.rows).toEqual([
      [0, 'v0'],
      [1, 'x'],
      [2, 'x'],
    ]);
    expect(select.rowCounts).toEqual([3]);
    await conn.close();
  });

  it.each([
    ['isql', 'set chained on\n', 'rollback\n'],
    ['jconnect', 'set CHAINED on', 'rollback'],
    ['jtds', 'SET CHAINED ON', 'IF @@TRANCOUNT > 0 ROLLBACK TRAN'],
  ])('%s/tx', async (client, chainedOn, rollback) => {
    const { conn } = await replay(`${client}/tx`);
    await conn.query(chainedOn);
    expect(conn.inTransaction).toBe(false);
    // A select of global variables alone touches no table, so even in
    // chained mode it begins no transaction: DONE(COUNT), no INXACT.
    const result = await conn.query(
      `select @@trancount as tc, @@tranchained as chained${eol(client)}`,
    );
    expect(result.rows).toEqual([{ tc: 0, chained: 1 }]);
    expect(conn.inTransaction).toBe(false);
    await conn.query(rollback);
    expect(conn.inTransaction).toBe(false);
    await conn.close();
  });

  describe('isql/alltypes under type options', () => {
    const sql = [
      'select convert(tinyint, 255) as ti, convert(smallint, -32768) as si,',
      'convert(int, 2147483647) as i, convert(bigint, -9223372036854775808) as bi,',
      'convert(unsigned int, 4294967295) as ui,',
      'convert(unsigned bigint, 18446744073709551615) as ubi, convert(real, 1.5) as r,',
      'convert(float, -2.25e100) as f,',
      'convert(numeric(38,10), -1234567890123456789012345678.0123456789) as n,',
      'convert(decimal(5,2), 123.45) as dec, convert(money, -922337203685477.5807) as m,',
      "convert(smallmoney, 214748.3647) as sm, convert(datetime, '2026-01-02 03:04:05.123') as dt,",
      "convert(smalldatetime, '2026-01-02 03:04') as sdt, convert(date, '2026-01-02') as d,",
      "convert(time, '03:04:05.123') as t,",
      "convert(bigdatetime, '2026-01-02 03:04:05.123456') as bdt,",
      "convert(bigtime, '03:04:05.123456') as bt, convert(bit, 1) as b,",
      "convert(char(5), 'ab') as c, convert(varchar(10), 'xyz') as vc,",
      "convert(unichar(3), 'u') as uc, convert(univarchar(10), 'uni') as uvc,",
      'convert(binary(4), 0x01020304) as bin, convert(varbinary(8), 0xdeadbeef) as vbin,',
      'convert(int, null) as nulli, convert(varchar(10), null) as nullvc\n',
    ].join(' ');
    const KEYS = ['bi', 'ubi', 'n', 'dec', 'm', 'sm', 'dt', 'sdt', 'd', 't', 'bdt', 'bt', 'nulli'];
    const pick = (row: Row | undefined): unknown[] => KEYS.map((key) => row?.[key]);

    const DEFAULTS = [
      -(2n ** 63n),
      2n ** 64n - 1n,
      '-1234567890123456789012345678.0123456789',
      '123.45',
      '-922337203685477.5807',
      '214748.3647',
      '2026-01-02 03:04:05.123',
      '2026-01-02 03:04:00',
      '2026-01-02',
      '03:04:05.123',
      '2026-01-02 03:04:05.123456',
      '03:04:05.123456',
      null,
    ];
    const LOSSY = [
      -(2 ** 63),
      2 ** 64,
      -1.2345678901234569e27,
      123.45,
      -922337203685477.6,
      214748.3647,
    ];
    const DATES = [
      new Date('2026-01-02T03:04:05.123Z'),
      new Date('2026-01-02T03:04:00.000Z'),
      new Date('2026-01-02T00:00:00.000Z'),
      new Date('1900-01-01T03:04:05.123Z'),
      new Date('2026-01-02T03:04:05.123Z'),
      new Date('1900-01-01T03:04:05.123Z'),
    ];

    it('decode exactly by default', async () => {
      const { conn } = await replay('isql/alltypes');
      expect(pick((await conn.query(sql)).rows[0])).toEqual(DEFAULTS);
      const unset = undefined;
      const result = await conn.query(sql, [], { rowMode: unset, types: unset });
      expect(pick(result.rows[0])).toEqual(DEFAULTS);
      await conn.close();
    });

    it("follow the connection's types, which a request overrides choice by choice", async () => {
      const { conn } = await replay('isql/alltypes', {
        types: { bigint: 'number', decimal: 'number', dateTime: 'date' },
      });
      expect(pick((await conn.query(sql)).rows[0])).toEqual([...LOSSY, ...DATES, null]);
      const strings = await conn.query(sql, [], {
        types: { bigint: 'string', dateTime: 'string' },
      });
      expect(pick(strings.rows[0])).toEqual([
        '-9223372036854775808',
        '18446744073709551615',
        ...LOSSY.slice(2),
        ...DEFAULTS.slice(6),
      ]);
      // The next request is back to the connection's.
      expect(pick((await conn.query(sql)).rows[0])).toEqual([...LOSSY, ...DATES, null]);
      await conn.close();
    });

    it("leave the driver's own requests to the defaults", async () => {
      const { conn, session } = await replay('isql/alltypes', {
        types: { bigint: 'string', decimal: 'number', dateTime: 'date' },
      });
      // A query with the connection's choices, then SQL the driver runs itself.
      expect(pick((await conn.query(sql)).rows[0])?.[6]).toBeInstanceOf(Date);
      const { tokens } = await session.runSql(sql);
      const row = tokens.find((t) => t.type === 'ROW');
      expect(row?.type === 'ROW' && row.values.slice(3, 4)).toEqual([-(2n ** 63n)]);
      expect(row?.type === 'ROW' && row.values.slice(12, 18)).toEqual(DEFAULTS.slice(6, 12));
      await conn.close();
    });

    it('reject a choice that is not one before sending', async () => {
      const { conn } = await replay('isql/alltypes');
      const bad = (types: unknown): Promise<unknown> =>
        rejection(conn.query(sql, [], { types: types as TypeOptions }));
      expect(await bad({ dateTime: 'iso' })).toBeInstanceOf(RangeError);
      expect(await bad({ bigint: BigInt })).toBeInstanceOf(RangeError);
      expect(await bad('string')).toBeInstanceOf(TypeError);
      expect(await bad({ datetime: 'date' })).toBeInstanceOf(TypeError);
      expect(conn.state).toBe('ready');
      await conn.close();
    });
  });

  it('jconnect/proc: use tempdb updates the database', async () => {
    const { conn } = await replay('jconnect/proc');
    expect(conn.database).toBe('master');
    const result = await conn.query('use tempdb');
    expect(conn.database).toBe('tempdb');
    expect(result.messages.map((m) => m.number)).toEqual([5701]);
    await conn.close();
  });
});
