// `conn.query()` (docs/research/ecosystem.md §4.3, docs/protocol/03 §2, §5,
// §6): against a scripted server, and against responses replayed from the
// isql, jConnect and jTDS captures (big-endian for jConnect).

import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { describe, expect, expectTypeOf, it, onTestFinished } from 'vitest';
import { type ConnectOptions, resolveConfig } from '../../src/config.ts';
import { Connection, connect } from '../../src/connection.ts';
import type { QueryTraceContext } from '../../src/diagnostics.ts';
import { AseError, ServerError, type ServerMessage } from '../../src/errors.ts';
import type { ByteOrder } from '../../src/protocol/bytes/byte-reader.ts';
import {
  CANONICAL_CAPABILITIES,
  type Capabilities,
  encodeCapabilityToken,
  RequestCapability,
} from '../../src/protocol/capabilities.ts';
import { PacketType } from '../../src/protocol/packet.ts';
import { DoneStatus, TranState } from '../../src/protocol/tokens/done.ts';
import { EnvChangeType } from '../../src/protocol/tokens/envchange.ts';
import { TokenCode } from '../../src/protocol/tokens/index.ts';
import { LoginStatus } from '../../src/protocol/tokens/loginack.ts';
import { encodeParamFormat, type ParamFormat } from '../../src/protocol/tokens/paramfmt.ts';
import type { QueryResult, Row } from '../../src/result.ts';
import { openSession, type Session } from '../../src/session/session.ts';
import type { Params } from '../../src/sql/placeholders.ts';
import { type Statement, sql as sqlTag } from '../../src/sql/statement.ts';
import { DataType } from '../../src/types/datatypes.ts';
import { numericLength } from '../../src/types/numeric.ts';
import type { TypeOptions } from '../../src/types/type-options.ts';
import { type Capture, loadCapture } from '../helpers/captures.ts';
import { type ClientMessage, FakeServer, serverMessage } from '../helpers/fake-server.ts';
import { splitParamRequest } from '../helpers/params.ts';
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

/**
 * The SQL of a LANGUAGE request, or `undefined` for any other message:
 * of a plain one (status 0) unless `withParams`, which takes one with
 * parameters (status 0x01) too.
 */
function sqlOf(
  { payload }: ClientMessage | { payload: Buffer },
  order: ByteOrder = 'le',
  withParams = false,
): string | undefined {
  if (payload[0] !== TokenCode.LANGUAGE) return undefined;
  if (!(payload[5] === 0 || (withParams && payload[5] === 0x01))) return undefined;
  const length = order === 'le' ? payload.readUInt32LE(1) : payload.readUInt32BE(1);
  return payload.subarray(6, 5 + length).toString('utf8');
}

interface ScriptedLogin {
  /** The server charset in the login's CHARSET ENVCHANGE (`utf8` from it); `null` for no ENVCHANGE. Default iso_1. */
  readonly serverCharset?: string | null;
  /** What the login's CAPABILITY token grants; none when left out. */
  readonly capabilities?: Capabilities;
}

/**
 * A server that logs in, answers the setup batch with a DONE and the
 * logout with a DONE and a close, and every other request as `answer`
 * says: tokens for one response, or `null` to keep quiet. `answer` gets
 * the text of a LANGUAGE request, with parameters or not.
 */
function scripted(
  answer: (sql: string, message: ClientMessage) => Buffer[] | null,
  { serverCharset = 'iso_1', capabilities }: ScriptedLogin = {},
): FakeServer {
  return new FakeServer((message, index) => {
    if (message.type === PacketType.LOGIN) {
      return {
        packets: serverMessage([
          ...(serverCharset === null
            ? []
            : [envChangeBytes('le', EnvChangeType.CHARSET, 'utf8', serverCharset)]),
          envChangeBytes('le', EnvChangeType.DATABASE, 'master', 'master'),
          envChangeBytes('le', EnvChangeType.PACKET_SIZE, '2048'),
          loginAckBytes('le', LoginStatus.SUCCEED),
          ...(capabilities === undefined ? [] : [encodeCapabilityToken(capabilities, 'le')]),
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
    const tokens = answer(sqlOf(message, 'le', true) ?? '', message);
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

  it('refuses SQL that is no string or Statement, params of no kind, and an unknown row mode', async () => {
    const server = scripted(() => [doneBytes('le')]);
    const conn = await open(server);
    expect(await rejection(conn.query(1 as never))).toBeInstanceOf(TypeError);
    expect(await rejection(conn.query({ sql: 'select 1' } as never))).toBeInstanceOf(TypeError);
    expect(await rejection(conn.query('select ?', 5 as never))).toBeInstanceOf(TypeError);
    expect(await rejection(conn.query('select ?', new Map() as never))).toBeInstanceOf(TypeError);
    expect(await rejection(conn.query('select ?', null as never))).toBeInstanceOf(TypeError);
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

describe('query() with parameters', () => {
  /** The server grants what the driver asks for, as ASE 16 does. */
  const granted: ScriptedLogin = { capabilities: CANONICAL_CAPABILITIES };

  /** The request the server got last, taken apart. */
  function lastRequest(server: FakeServer) {
    const message = server.received.at(-1) as ClientMessage;
    expect(message.type).toBe(PacketType.NORMAL);
    return splitParamRequest(message.payload, 'le');
  }

  it('sends LANGUAGE (status 0x01), PARAMFMT and PARAMS as one message, each ? rewritten to @p1...', async () => {
    const server = scripted(() => selectA(1), granted);
    const conn = await open(server);
    const result = await conn.query("select ? as a, '?' as q, ? as b -- ?", [1, 'x']);
    expect(result.rows).toEqual([{ a: 1 }]);
    const request = lastRequest(server);
    expect(request.status).toBe(0x01);
    expect(request.text.toString('utf8')).toBe("select @p1 as a, '?' as q, @p2 as b -- ?");
    expect(request.formatType).toBe('PARAMFMT');
    expect(request.formats.map((f) => [f.name, f.dataType, f.length, f.status])).toEqual([
      ['@p1', DataType.INTN, 4, 0],
      ['@p2', DataType.VARCHAR, 255, 0],
    ]);
    expect(request.values).toEqual([1, 'x']);
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it(':name parameters: one per name however often it appears, numbered by first appearance', async () => {
    const server = scripted(() => selectA(1), granted);
    const conn = await open(server);
    await conn.query('select :b as b, :a as a, :b as b2', { a: 1, b: 'two' });
    const request = lastRequest(server);
    expect(request.text.toString('utf8')).toBe('select @p1 as b, @p2 as a, @p1 as b2');
    expect(request.formats.map((f) => f.name)).toEqual(['@p1', '@p2']);
    expect(request.values).toEqual(['two', 1]);
    await conn.close();
  });

  it('a Statement from the sql tag carries its own values; sql.* types give a type', async () => {
    const server = scripted(() => selectA(1), granted);
    const conn = await open(server);
    const id = 7;
    await conn.query(sqlTag`select ${id} as a, ${{ type: sqlTag.SmallInt, value: 7 }} as b`);
    const request = lastRequest(server);
    expect(request.text.toString('utf8')).toBe('select @p1 as a, @p2 as b');
    expect(request.formats.map((f) => [f.dataType, f.length])).toEqual([
      [DataType.INTN, 4],
      [DataType.INTN, 2],
    ]);
    expect(request.values).toEqual([7, 7]);
    const statement: Statement = sqlTag`select ${id}`;
    expect(await rejection(conn.query(statement, [1] as never))).toBeInstanceOf(TypeError);
    expect(server.received).toHaveLength(3);
    await conn.close();
  });

  it('without params the SQL goes as it is, placeholders and all; [] binds no placeholder', async () => {
    const server = scripted(() => [doneBytes('le')], granted);
    const conn = await open(server);
    await conn.query('select ?');
    expect(lastRequest(server)).toMatchObject({ status: 0, formatType: undefined });
    expect(sqlOf(server.received.at(-1) as ClientMessage)).toBe('select ?');
    await conn.query('select 1', []);
    expect(lastRequest(server)).toMatchObject({ status: 0, formatType: undefined });
    await conn.query("select '?'", []);
    expect(sqlOf(server.received.at(-1) as ClientMessage)).toBe("select '?'");
    const error = await rejection(conn.query('select ?', []));
    expect(error).toMatchObject({ code: 'EPARAM' });
    expect(server.received).toHaveLength(5);
    await conn.close();
  });

  it('rejects with EPARAM before sending anything, naming the parameter; the connection stays usable', async () => {
    const server = scripted(() => selectA(1), granted);
    const conn = await open(server);
    const eparam = async (sql: string, params: Params): Promise<string> => {
      const error = await rejection(conn.query(sql, params));
      expect(error).toBeInstanceOf(AseError);
      expect(error).toMatchObject({ code: 'EPARAM' });
      return error.message;
    };
    expect(await eparam('select ?, ?', [1])).toMatch(/2 \? placeholders but 1 value was given/);
    expect(await eparam('select :a', { a: 1, b: 2 })).toMatch(/"b" isn't used/);
    expect(await eparam('select :a', [1])).toMatch(/:a placeholder/);
    expect(await eparam('select ?, ?', [1, Symbol('x')])).toMatch(/^parameter \?2: /);
    expect(await eparam('select ?', [Number.NaN])).toMatch(/^parameter \?1: /);
    expect(await eparam('select ?', [{}])).toMatch(/^parameter \?1: /);
    expect(await eparam('select :id', { id: () => 1 })).toMatch(/^parameter :id: /);
    expect(await eparam('select ?', [{ type: sqlTag.TinyInt, value: 256 }])).toMatch(
      /^parameter \?1: /,
    );
    expect(await eparam('select ?', [{ type: 'nchar', value: 'x' }])).toMatch(/^parameter \?1: /);
    expect(server.received).toHaveLength(2);
    expect(conn.state).toBe('ready');
    expect((await conn.query('select ?', [1])).rows).toEqual([{ a: 1 }]);
    await conn.close();
  });

  it('sends each value as it was at the call, though the caller changes it before the request runs', async () => {
    const server = scripted(() => [doneBytes('le')], granted);
    const conn = await open(server);
    const buffer = Buffer.alloc(4);
    const date = new Date(Date.UTC(2026, 0, 2));
    const typed = { type: sqlTag.Int, value: 1 };
    const bytes = { type: sqlTag.VarBinary, value: Buffer.of(1) };
    const pending: Promise<unknown>[] = [];
    for (let i = 0; i < 3; i += 1) {
      buffer.writeInt32BE(i);
      pending.push(conn.query('select ?', [buffer]));
    }
    pending.push(conn.query('select ?, ?, ?', [date, typed, bytes]));
    date.setUTCFullYear(1999);
    typed.value = 999;
    bytes.value[0] = 9;
    await Promise.all(pending);
    const values = server.received.slice(2).map((m) => splitParamRequest(m.payload, 'le').values);
    expect(values).toEqual([
      [Buffer.of(0, 0, 0, 0)],
      [Buffer.of(0, 0, 0, 1)],
      [Buffer.of(0, 0, 0, 2)],
      ['2026-01-02 00:00:00.000000', 1, Buffer.of(1)],
    ]);
    await conn.close();
  });

  it('refuses an output parameter: a query returns none', async () => {
    const server = scripted(() => [doneBytes('le')], granted);
    const conn = await open(server);
    for (const output of [true, 1]) {
      const error = await rejection(
        conn.query('select :x', { x: { type: sqlTag.Int, value: null, output } } as never),
      );
      expect(error).toMatchObject({ code: 'EPARAM' });
      expect(error.message).toMatch(/^parameter :x: output parameters are for procedure calls/);
    }
    const error = await rejection(
      conn.query('select ?, ?', [1, { type: sqlTag.Int, value: null, output: true }]),
    );
    expect(error).toMatchObject({ code: 'EPARAM' });
    expect(error.message).toMatch(/^parameter \?2: output parameters are for procedure calls/);
    expect(server.received).toHaveLength(2);
    await conn.query('select ?', [{ type: sqlTag.Int, value: null, output: false }]);
    expect(lastRequest(server).formats[0]?.status).toBe(0x20);
    await conn.close();
  });

  it("a string the server's charset can't hold goes as UTF-16, one it holds as varchar", async () => {
    const formats = async (login: ScriptedLogin, values: string[]) => {
      const server = scripted(() => [doneBytes('le')], login);
      const conn = await open(server);
      await conn.query(values.map(() => 'select ?').join(' '), values);
      await conn.close();
      const request = splitParamRequest(server.received[2]?.payload as Buffer, 'le');
      expect(request.values).toEqual(values);
      return request.formats.map((f) => [f.dataType, f.userType]);
    };
    const VARCHAR = [DataType.VARCHAR, 0];
    const UNIVARCHAR = [DataType.LONGBINARY, 35];
    // The iso_1 server holds é, not 中: sending 中 as varchar would be error 2402.
    expect(await formats(granted, ['abc', 'café', 'a中'])).toEqual([VARCHAR, VARCHAR, UNIVARCHAR]);
    // A utf8 server holds both.
    expect(await formats({ ...granted, serverCharset: 'utf8' }, ['café', 'a中'])).toEqual([
      VARCHAR,
      VARCHAR,
    ]);
    // A server charset the login didn't name: only ASCII counts as held.
    expect(await formats({ ...granted, serverCharset: null }, ['abc', 'café'])).toEqual([
      VARCHAR,
      UNIVARCHAR,
    ]);
  });

  it('strings and buffers past 16 384 bytes go as BLOB', async () => {
    const server = scripted(() => [doneBytes('le')], granted);
    const conn = await open(server);
    const values = ['x'.repeat(20_000), Buffer.alloc(20_000, 7), '中'.repeat(10_000)];
    await conn.query('select ?, ?, ?', values);
    const request = lastRequest(server);
    expect(request.formats.map((f) => [f.dataType, f.blobType])).toEqual([
      [DataType.BLOB, 3],
      [DataType.BLOB, 4],
      [DataType.BLOB, 5],
    ]);
    expect(request.values).toEqual(values);
    await conn.close();
  });

  it("PARAMFMT2 when PARAMFMT's length can't hold the format and the server granted WIDETABLE", async () => {
    const count = 5000;
    const sql = `select ${Array.from({ length: count }, () => '?').join('+')}`;
    const values = Array.from({ length: count }, (_, i) => i);
    const server = scripted(() => [doneBytes('le')], granted);
    const conn = await open(server);
    await conn.query(sql, values);
    const request = lastRequest(server);
    expect(request.formatType).toBe('PARAMFMT2');
    expect(request.formats).toHaveLength(count);
    expect(request.formats.at(-1)?.name).toBe(`@p${count}`);
    expect(request.values).toEqual(values);
    await conn.close();

    const request2 = new Set(CANONICAL_CAPABILITIES.request);
    request2.delete(RequestCapability.WIDETABLE);
    const narrow = scripted(() => [doneBytes('le')], {
      capabilities: { request: request2, response: CANONICAL_CAPABILITIES.response },
    });
    const old = await open(narrow);
    const error = await rejection(old.query(sql, values));
    expect(error).toMatchObject({ code: 'EPARAM' });
    expect(error.message).toMatch(/PARAMFMT2 \(WIDETABLE\)/);
    // A format PARAMFMT holds needs no WIDETABLE.
    await old.query('select ?', [1]);
    expect(lastRequest(narrow).formatType).toBe('PARAMFMT');
    await old.close();
  });

  it("a type the server didn't grant is EPARAM, naming the parameter and the capability", async () => {
    // No CAPABILITY token in the login: nothing granted.
    const server = scripted(() => [doneBytes('le')]);
    const conn = await open(server);
    const refused = async (value: unknown, bit: number, name: string) => {
      const error = await rejection(conn.query('select ?, ?', [1, value]));
      expect(error).toMatchObject({ code: 'EPARAM' });
      expect(error.message).toMatch(
        new RegExp(`^parameter \\?2: .*capability ${bit} \\(${name}\\)`),
      );
    };
    await refused(2 ** 40, 51, 'DATA_INT8');
    await refused(2n ** 63n, 64, 'DATA_UINTN');
    await refused(new Date(0), 93, 'DATA_BIGDATETIME');
    await refused({ type: sqlTag.Date, value: '2026-01-02' }, 71, 'DATA_DATE');
    await refused({ type: sqlTag.Time, value: '13:14:15' }, 72, 'DATA_TIME');
    await refused('a中', 66, 'DATA_NLBIN');
    await refused('x'.repeat(20_000), 55, 'OBJECT_CHAR');
    await refused(Buffer.alloc(20_000), 57, 'OBJECT_BINARY');
    await refused({ type: sqlTag.UniText, value: 'x' }, 84, 'REQ_BLOB_NCHAR_16');
    expect(server.received).toHaveLength(2);
    // What every server takes still goes.
    await conn.query('select ?, ?, ?, ?', [1, 'x', 1.5, Buffer.of(1)]);
    expect(lastRequest(server).values).toEqual([1, 'x', 1.5, Buffer.of(1)]);
    await conn.close();
  });

  it("a Date's time is its fields as types.timeZone reads them", async () => {
    const saved = process.env.TZ;
    process.env.TZ = 'America/New_York';
    onTestFinished(() => {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    });
    const date = new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 123));
    const local = '2026-01-01 22:04:05.123000';
    const server = scripted(() => [doneBytes('le')], granted);
    const conn = await connect({
      host: 'fake',
      user: 'u',
      socket: server.socket,
      types: { timeZone: 'local' },
    });
    await conn.query('select ?', [date]);
    expect(lastRequest(server).values).toEqual([local]);
    await conn.query('select ?', [date], { types: { timeZone: 'utc' } });
    expect(lastRequest(server).values).toEqual(['2026-01-02 03:04:05.123000']);
    await conn.close();
  });

  it('traces the SQL as given, not rewritten, and no values', async () => {
    const server = scripted(() => selectA(1), granted);
    const conn = await open(server);
    const seen: QueryTraceContext[] = [];
    const onStart = (context: unknown) => seen.push(context as QueryTraceContext);
    subscribe('tracing:sybase-ase-node:query:start', onStart);
    try {
      await conn.query('select ? as a', [1]);
    } finally {
      unsubscribe('tracing:sybase-ase-node:query:start', onStart);
    }
    expect(seen.map((context) => context.sql)).toEqual(['select ? as a']);
    expect(JSON.stringify(Object.keys(seen[0] ?? {}))).not.toMatch(/param/i);
    await conn.close();
  });

  it('types: a string or Statement, then an array or object of values', async () => {
    const conn = await open(scripted(() => selectA(1), granted));
    expectTypeOf(conn.query('select ?', [1])).toEqualTypeOf<Promise<QueryResult<Row>>>();
    expectTypeOf(conn.query('select :a', { a: 1 })).toEqualTypeOf<Promise<QueryResult<Row>>>();
    expectTypeOf(conn.query(sqlTag`select ${1}`)).toEqualTypeOf<Promise<QueryResult<Row>>>();
    expectTypeOf(conn.query(sqlTag`select ${1}`, undefined, { rowMode: 'array' })).toEqualTypeOf<
      Promise<QueryResult<unknown[]>>
    >();
    // A Statement carries its values: more is a type error, as at run time.
    // @ts-expect-error
    await rejection(conn.query(sqlTag`select ${1}`, [1]));
    await conn.close();
  });
});

// ---------------------------------------------------------------------------
// Capture replay: the client's requests were the same SQL, so the server's
// answers to them are the answers to ours.

/** The driver's `@p1`, `@p2`... as jConnect names the same parameters: `@p0`, `@p1`... */
function jConnectNames(sql: string): string {
  return sql.replace(/@p(\d+)/g, (_, n: string) => `@p${Number(n) - 1}`);
}

/**
 * A connection over `capture`'s login response, in its byte order. A
 * LANGUAGE request whose text matches one the client sent gets the
 * captured response to it, one with parameters when its text is the
 * client's but for jConnect's names (`@p0` for the driver's `@p1`); the
 * setup batch gets a DONE.
 */
async function replay(
  file: string,
  options: Partial<ConnectOptions> = {},
): Promise<{ conn: Connection; session: Session; capture: Capture; server: FakeServer }> {
  const capture = loadCapture(file);
  const order = capture.byteOrder;
  const { c2s, s2c } = capture.messages;
  const packets = (index: number): Buffer[] => (s2c[index]?.packets ?? []).map((p) => p.bytes);
  const server = new FakeServer((message, index) => {
    if (message.type === PacketType.LOGIN) return { packets: packets(0) };
    if (message.payload[0] === TokenCode.LOGOUT) {
      return { packets: serverMessage([doneBytes(order)]), close: true };
    }
    let sql = sqlOf(message, order);
    let at = c2s.findIndex((m) => sql !== undefined && sqlOf(m, order) === sql);
    if (at === -1 && message.payload[5] === 0x01) {
      sql = jConnectNames(sqlOf(message, order, true) ?? '');
      at = c2s.findIndex((m) => m.payload[5] === 0x01 && sqlOf(m, order, true) === sql);
    }
    if (at > 0) return { packets: packets(at) };
    if (index === 1) return { packets: serverMessage([doneBytes(order)]) };
    throw new Error(`${file}: no captured response to ${JSON.stringify(sql)}`);
  });
  const config = resolveConfig({ host: 'fake', user: 'u', socket: server.socket, ...options });
  const session = await openSession({ ...config, byteOrder: order });
  return { conn: new Connection(session), session, capture, server };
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

  it("jconnect/prepared: the request is jConnect's fallback request but for the names and two documented choices", async () => {
    const { conn, capture, server } = await replay('jconnect/prepared');
    const order = capture.byteOrder;
    const result = await conn.query('select ? as i, ? as s, ? as d, ? as n, ? as nul', [
      42,
      'hello',
      { type: sqlTag.BigDateTime, value: '2026-01-02 03:04:05.123' },
      { type: sqlTag.Numeric, value: '-12345.6789' },
      { type: sqlTag.VarChar, value: null },
    ]);
    expect(result.rows).toEqual([
      { i: 42, s: 'hello', d: '2026-01-02 03:04:05.123000', n: '-12345.6789', nul: null },
    ]);

    const ours = splitParamRequest(server.received.at(-1)?.payload as Buffer, order);
    const sent = capture.messages.c2s.find((m) =>
      sqlOf(m, order, true)?.startsWith('select @p0 as i'),
    );
    const theirs = splitParamRequest(sent?.payload as Buffer, order);
    // LANGUAGE with status 0x01, jConnect's text but for the names.
    expect([ours.status, theirs.status]).toEqual([0x01, 0x01]);
    // Their names are as long as ours, so the token is theirs byte for byte.
    expect(jConnectNames(ours.languageBytes.toString('latin1'))).toBe(
      theirs.languageBytes.toString('latin1'),
    );
    // PARAMFMT: jConnect's, but the driver names its parameters (03 §2.2),
    // declares a NUMN at its precision's length and a BIGDATETIMEN with
    // scale 6 (D37, test/unit/protocol/params.test.ts).
    expect(ours.formatType).toBe(theirs.formatType);
    const expected: ParamFormat[] = theirs.formats.map((f, i) => ({
      ...f,
      name: `@p${i + 1}`,
      ...(f.dataType === DataType.NUMN && { length: numericLength(f.precision ?? 38) }),
      ...(f.dataType === DataType.BIGDATETIMEN && { scale: 6 }),
    }));
    const latin1 = (text: string) => Buffer.from(text, 'latin1');
    expect(ours.formatBytes.toString('hex')).toBe(
      encodeParamFormat(expected, order, latin1, false).toString('hex'),
    );
    // PARAMS: byte for byte.
    expect(ours.valuesBytes.toString('hex')).toBe(theirs.valuesBytes.toString('hex'));
    await conn.close();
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
