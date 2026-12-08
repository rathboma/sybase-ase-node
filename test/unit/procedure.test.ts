// `conn.callProcedure()` (docs/protocol/03 §3): against a scripted server,
// and against jConnect's and jTDS's calls of capture_p replayed from the
// captures (big-endian for jConnect).

import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { QueryTraceContext } from '../../src/diagnostics.ts';
import { AseError, ServerError } from '../../src/errors.ts';
import { CANONICAL_CAPABILITIES, RequestCapability } from '../../src/protocol/capabilities.ts';
import { RpcOptions } from '../../src/protocol/requests/rpc.ts';
import { DoneStatus } from '../../src/protocol/tokens/done.ts';
import { EedStatus } from '../../src/protocol/tokens/eed.ts';
import { TokenCode } from '../../src/protocol/tokens/index.ts';
import { ParamStatus } from '../../src/protocol/tokens/paramfmt.ts';
import type { ProcedureResult, Row } from '../../src/result.ts';
import { sql } from '../../src/sql/statement.ts';
import { DataType } from '../../src/types/datatypes.ts';
import {
  open,
  procedureOf,
  rejection,
  replay,
  type ScriptedLogin,
  scripted,
} from '../helpers/connections.ts';
import type { ClientMessage } from '../helpers/fake-server.ts';
import { splitRpcRequest } from '../helpers/params.ts';
import {
  doneBytes,
  eedBytes,
  outputParamsBytes,
  type ResultColumn,
  returnStatusBytes,
  returnValueBytes,
  rowBytes,
  rowFmt2Bytes,
  tokenBytes,
} from '../helpers/tokens.ts';

const { MORE, COUNT, ERROR, EVENT } = DoneStatus;
const granted: ScriptedLogin = { capabilities: CANONICAL_CAPABILITIES };

const ECHO: ResultColumn[] = [{ name: 'echo', type: 'int' }];

/** DONEINPROC, as ASE ends each statement inside a procedure (03 §3.3). */
function inProc(status = 0, count = 1): Buffer {
  return doneBytes('le', MORE | COUNT | EVENT | status, count, { code: TokenCode.DONEINPROC });
}

/** What `capture_p 5, @b output` answers, as on the wire (LIVE, 03 §3.3). */
function captureP(
  outputs = outputParamsBytes('le', [{ name: '', type: 'varchar', value: 'out5' }]),
) {
  return [
    inProc(),
    rowFmt2Bytes('le', ECHO),
    rowBytes('le', ECHO, [5]),
    inProc(),
    inProc(),
    returnStatusBytes('le', 7),
    ...outputs,
    doneBytes('le', 0, 1),
  ];
}

/** The calls the server received, taken apart. */
function calls(received: readonly ClientMessage[]) {
  return received
    .filter((m) => procedureOf(m) !== undefined)
    .map((m) => splitRpcRequest(m.payload, 'le'));
}

describe('callProcedure()', () => {
  it('sends one DBRPC request, positional parameters and an output, and resolves with everything', async () => {
    const server = scripted(() => captureP(), granted);
    const conn = await open(server);
    const result = await conn.callProcedure('capture_p', [5, sql.Output(sql.VarChar)]);
    expect(result).toEqual({
      resultSets: [
        { columns: [expect.objectContaining({ name: 'echo', type: 'int' })], rows: [{ echo: 5 }] },
      ],
      rows: [{ echo: 5 }],
      rowCounts: [1, 1, 1],
      statementCounts: [1],
      messages: [],
      returnStatus: 7,
      outputParams: { 1: 'out5' },
    });
    const [call] = calls(server.received);
    expect(call?.name.toString()).toBe('capture_p');
    expect(call?.options).toBe(RpcOptions.PARAMS);
    expect(call?.formats.map((f) => [f.name, f.status, f.dataType])).toEqual([
      ['', 0, DataType.INTN],
      ['', ParamStatus.RETURN | ParamStatus.NULL_ALLOWED, DataType.LONGCHAR],
    ]);
    expect(call?.values).toEqual([5, null]);
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it('named parameters: @ put before each key, outputs keyed as given', async () => {
    const server = scripted(
      () =>
        captureP(
          outputParamsBytes('le', [
            { name: '@b', type: 'varchar', value: 'out5' },
            { name: '@c', type: 'int', value: 8 },
          ]),
        ),
      granted,
    );
    const conn = await open(server);
    const result = await conn.callProcedure('capture_p', {
      '@c': sql.Output(sql.Int, 7),
      a: 5,
      b: { type: sql.VarChar(20), value: null, output: true },
    });
    expect(result.outputParams).toEqual({ b: 'out5', '@c': 8 });
    const [call] = calls(server.received);
    expect(call?.formats.map((f) => [f.name, f.status & ParamStatus.RETURN])).toEqual([
      ['@c', 1],
      ['@a', 0],
      ['@b', 1],
    ]);
    expect(call?.formats[2]).toMatchObject({ dataType: DataType.VARCHAR, length: 20 });
    expect(call?.values).toEqual([7, 5, null]);
    await conn.close();
  });

  it('a hole or undefined in an array is NULL; an undefined named value is left out', async () => {
    const server = scripted(() => [returnStatusBytes('le', 0), doneBytes('le')], granted);
    const conn = await open(server);
    // biome-ignore lint/suspicious/noSparseArray: the hole is the point
    await conn.callProcedure('p', [, 2, undefined]);
    await conn.callProcedure('p', { a: 1, b: undefined });
    const [positional, named] = calls(server.received);
    expect(positional?.values).toEqual([null, 2, null]);
    expect(named?.formats.map((f) => f.name)).toEqual(['@a']);
    await conn.close();
  });

  it('without parameters: DBRPC alone; recompile sets its option', async () => {
    const server = scripted(() => [returnStatusBytes('le', 0), doneBytes('le')], granted);
    const conn = await open(server);
    expect(await conn.callProcedure('sp_who')).toEqual({
      resultSets: [],
      rows: [],
      rowCounts: [],
      statementCounts: [],
      messages: [],
      returnStatus: 0,
      outputParams: {},
    });
    await conn.callProcedure('sp_who', [], { recompile: true });
    await conn.callProcedure('sp_who', {}, { recompile: false });
    expect(calls(server.received).map((c) => [c.options, c.formatType])).toEqual([
      [0, undefined],
      [RpcOptions.RECOMPILE, undefined],
      [0, undefined],
    ]);
    await conn.close();
  });

  it('takes RETURNVALUE tokens for outputs, as a server without WIDETABLE sends them', async () => {
    const server = scripted(
      () => [
        returnStatusBytes('le', 42),
        returnValueBytes('le', { name: '', type: 'varchar', value: 'out5' }),
        returnValueBytes('le', { name: '', type: 'int', value: 101 }),
        doneBytes('le', 0, 1),
      ],
      granted,
    );
    const conn = await open(server);
    const result = await conn.callProcedure('pp', [
      5,
      sql.Output(sql.VarChar),
      sql.Output(sql.Int, 100),
    ]);
    expect(result).toMatchObject({ returnStatus: 42, outputParams: { 1: 'out5', 2: 101 } });
    await conn.close();
  });

  it('several result sets, rows as arrays when asked, values as types says', async () => {
    const BIG: ResultColumn[] = [{ name: 'n', type: 'int' }];
    const server = scripted(
      () => [
        rowFmt2Bytes('le', ECHO),
        rowBytes('le', ECHO, [1]),
        inProc(),
        rowFmt2Bytes('le', BIG),
        rowBytes('le', BIG, [2]),
        rowBytes('le', BIG, [3]),
        inProc(0, 2),
        returnStatusBytes('le', 0),
        doneBytes('le', 0, 2),
      ],
      granted,
    );
    const conn = await open(server);
    const result = await conn.callProcedure('sp_help', ['t'], { rowMode: 'array' });
    expect(result.resultSets.map((s) => s.rows)).toEqual([[[1]], [[2], [3]]]);
    expect(result.rowCounts).toEqual([1, 2]);
    await conn.close();
  });

  it('a missing procedure rejects with the server error once the response is in; the connection stays usable', async () => {
    let calls = 0;
    const server = scripted((_, message) => {
      calls += 1;
      if (calls === 1) {
        return [
          eedBytes('le', {
            number: 2812,
            severity: 16,
            message: "Stored procedure 'nope' not found.",
          }),
          returnStatusBytes('le', -6),
          doneBytes('le', ERROR, 1),
        ];
      }
      expect(procedureOf(message)).toBe('sp_who');
      return [returnStatusBytes('le', 0), doneBytes('le')];
    }, granted);
    const conn = await open(server);
    const error = await rejection(conn.callProcedure('nope'));
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ code: 'ESERVER', number: 2812 });
    expect((error as ServerError).partial).toMatchObject({ returnStatus: -6, outputParams: {} });
    expect(conn.state).toBe('ready');
    expect((await conn.callProcedure('sp_who')).returnStatus).toBe(0);
    await conn.close();
  });

  it('an error inside the procedure: its procedure and line; the outputs that came back in partial', async () => {
    const paramFmt = tokenBytes('le', TokenCode.PARAMFMT, (w) => {
      w.u16(1).u8(5).bytes(Buffer.from('table')).u8(0).i32(2).u8(0x27).u8(4).u8(0);
    });
    const server = scripted(
      () => [
        inProc(),
        eedBytes('le', {
          number: 2601,
          severity: 16,
          message: 'Attempt to insert duplicate key row',
          status: EedStatus.FOLLOWS,
          procedure: 'pdup',
          line: 3,
        }),
        paramFmt,
        tokenBytes('le', TokenCode.PARAMS, (w) => w.u8(4).bytes(Buffer.from('tdup'))),
        doneBytes('le', MORE),
        eedBytes('le', { number: 3621, severity: 10, message: 'Command has been aborted.' }),
        inProc(ERROR, 0),
        inProc(),
        returnStatusBytes('le', 5),
        ...outputParamsBytes('le', [{ name: '@o', type: 'varchar', value: 'after' }]),
        doneBytes('le', 0, 1),
      ],
      granted,
    );
    const conn = await open(server);
    const error = (await rejection(
      conn.callProcedure('pdup', { o: sql.Output(sql.VarChar) }),
    )) as ServerError;
    expect(error).toMatchObject({ number: 2601, procedure: 'pdup', line: 3 });
    expect(error.messages.map((m) => m.number)).toEqual([2601, 3621]);
    // The EED's extra data isn't an output parameter (03 §6.1).
    expect(error.partial).toMatchObject({ returnStatus: 5, outputParams: { o: 'after' } });
    expect(error.partial?.messages).toBe(error.messages);
    await conn.close();
  });

  it('rejects before sending anything: a value the type can not hold, a name the charset can not hold', async () => {
    const server = scripted(() => [returnStatusBytes('le', 0), doneBytes('le')], {
      ...granted,
      serverCharset: 'iso_1',
    });
    const conn = await open(server, undefined);
    const before = server.received.length;
    const bad = await rejection(conn.callProcedure('p', [1, { type: sql.TinyInt, value: 300 }]));
    expect(bad).toMatchObject({
      code: 'EPARAM',
      message: expect.stringMatching(/^parameter \[1\]: /),
    });
    const named = await rejection(conn.callProcedure('p', { n: { type: sql.Int, value: 'x' } }));
    expect(named).toMatchObject({
      code: 'EPARAM',
      message: expect.stringMatching(/^parameter @n: /),
    });
    const dup = await rejection(conn.callProcedure('p', { a: 1, '@a': 2 }));
    expect(dup).toMatchObject({ code: 'EPARAM' });
    // A numeric without its precision: ASE 16.0 misreads a named one of another size.
    const unsized = await rejection(
      conn.callProcedure('p', { t: { type: sql.Decimal, value: '1.5' } }),
    );
    expect(unsized).toMatchObject({
      code: 'EPARAM',
      message: expect.stringMatching(
        /^parameter @t: a named or output decimal parameter of a procedure call needs/,
      ),
    });
    expect(await rejection(conn.callProcedure('p', [sql.Output(sql.Numeric)]))).toMatchObject({
      code: 'EPARAM',
      message: expect.stringMatching(/^parameter \[0\]: /),
    });
    expect(server.received.length).toBe(before);
    // A positional input goes at its own size, as jConnect sends it (03 §3.2).
    await conn.callProcedure('p', [{ type: sql.Decimal, value: '1.5' }, 2n ** 70n]);
    expect(server.received.length).toBe(before + 1);
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it('a name over 255 bytes goes as DBRPC2 if the server granted it, else EPARAM', async () => {
    const name = `tempdb.dbo.${'p'.repeat(255)}`;
    const server = scripted(() => [returnStatusBytes('le', 0), doneBytes('le')], granted);
    const conn = await open(server);
    await conn.callProcedure(name, [1]);
    const message = server.received.at(-1) as ClientMessage;
    expect(message.payload[0]).toBe(TokenCode.DBRPC2);
    expect(procedureOf(message)).toBe(name);
    await conn.close();

    const request = new Set(CANONICAL_CAPABILITIES.request);
    request.delete(RequestCapability.REQ_DBRPC2);
    const old = scripted(() => [returnStatusBytes('le', 0), doneBytes('le')], {
      capabilities: { request, response: CANONICAL_CAPABILITIES.response },
    });
    const oldConn = await open(old);
    const error = await rejection(oldConn.callProcedure(name));
    expect(error).toMatchObject({
      code: 'EPARAM',
      message: expect.stringMatching(/capability 87/),
    });
    expect(oldConn.state).toBe('ready');
    await oldConn.close();
  });

  it('runs in turn with queries, one at a time', async () => {
    const server = scripted(
      (text) =>
        text === ''
          ? [returnStatusBytes('le', 3), doneBytes('le')]
          : [rowFmt2Bytes('le', ECHO), rowBytes('le', ECHO, [1]), doneBytes('le', COUNT, 1)],
      granted,
    );
    const conn = await open(server);
    const [a, b, c] = await Promise.all([
      conn.query('select 1 as echo'),
      conn.callProcedure('p'),
      conn.query('select 1 as echo'),
    ]);
    expect([a.rows, b.returnStatus, c.rows]).toEqual([[{ echo: 1 }], 3, [{ echo: 1 }]]);
    await conn.close();
  });

  it('rejects with ECLOSED when the connection closes before the call', async () => {
    const conn = await open(scripted(() => [doneBytes('le')], granted));
    conn.destroy();
    const error = await rejection(conn.callProcedure('p'));
    expect(error).toMatchObject({ code: 'ECLOSED' });
    expect(error).toBeInstanceOf(AseError);
  });

  it('refuses a procedure that is no name, params of no kind and options that are none', async () => {
    const conn = await open(scripted(() => [doneBytes('le')], granted));
    for (const procedure of ['', undefined, 5]) {
      expect(await rejection(conn.callProcedure(procedure as never))).toBeInstanceOf(TypeError);
    }
    expect(await rejection(conn.callProcedure('p', 'a' as never))).toBeInstanceOf(TypeError);
    expect(await rejection(conn.callProcedure('p', [], { recompile: 1 as never }))).toBeInstanceOf(
      TypeError,
    );
    expect(
      await rejection(conn.callProcedure('p', [], { rowMode: 'rows' as never })),
    ).toBeInstanceOf(RangeError);
    expect(
      await rejection(conn.callProcedure('p', [], { types: { x: 1 } as never })),
    ).toBeInstanceOf(TypeError);
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it('traces as exec <procedure>, with the procedure, and no values', async () => {
    const conn = await open(scripted(() => [returnStatusBytes('le', 0), doneBytes('le')], granted));
    const seen: QueryTraceContext[] = [];
    const onStart = (context: unknown) => seen.push(context as QueryTraceContext);
    subscribe('tracing:sybase-ase-node:query:start', onStart);
    try {
      await conn.callProcedure('dbo.p', { a: 'secret' });
    } finally {
      unsubscribe('tracing:sybase-ase-node:query:start', onStart);
    }
    expect(seen.map(({ sql, procedure }) => [sql, procedure])).toEqual([['exec dbo.p', 'dbo.p']]);
    expect(JSON.stringify(Object.keys(seen[0] ?? {}))).not.toMatch(/param/i);
    await conn.close();
  });

  it('types: rows as objects, or arrays with rowMode array; outputParams and returnStatus', async () => {
    const conn = await open(scripted(() => [returnStatusBytes('le', 0), doneBytes('le')], granted));
    expectTypeOf(conn.callProcedure('p')).toEqualTypeOf<Promise<ProcedureResult<Row>>>();
    expectTypeOf(conn.callProcedure('p', [1], { rowMode: 'array' })).toEqualTypeOf<
      Promise<ProcedureResult<unknown[]>>
    >();
    const result = await conn.callProcedure('p', { a: 1 });
    expectTypeOf(result.outputParams).toEqualTypeOf<Record<string, unknown>>();
    expectTypeOf(result.returnStatus).toEqualTypeOf<number | undefined>();
    await conn.close();
  });
});

describe('capture replay', () => {
  it.each(['jconnect', 'jtds'])(
    "%s/proc: the call is the client's but for the output's declared length, and its response replays",
    async (client) => {
      const { conn, capture, server } = await replay(`${client}/proc`);
      await conn.query('use tempdb');
      // jConnect and jTDS declare an output varchar at 255, which the driver
      // does when asked; left to it, it declares the longest (03 §3.2).
      const result = await conn.callProcedure('capture_p', [5, sql.Output(sql.VarChar(255))]);
      expect(result).toEqual({
        resultSets: [{ columns: [expect.objectContaining({ name: 'echo' })], rows: [{ echo: 5 }] }],
        rows: [{ echo: 5 }],
        rowCounts: [1, 1, 1],
        statementCounts: [1],
        messages: [],
        returnStatus: 7,
        outputParams: { 1: 'out5' },
      });

      const order = capture.byteOrder;
      const ours = splitRpcRequest(server.received.at(-1)?.payload as Buffer, order);
      const sent = capture.messages.c2s.find((m) => procedureOf(m, order) === 'capture_p');
      const theirs = splitRpcRequest(sent?.payload as Buffer, order);
      expect(ours.rpcBytes).toEqual(theirs.rpcBytes);
      expect(ours.formatType).toBe(theirs.formatType);
      expect(ours.valuesBytes).toEqual(theirs.valuesBytes);
      if (client === 'jconnect') {
        // jConnect's PARAMFMT byte for byte: status 0x21 for a NULL output.
        expect(ours.formatBytes).toEqual(theirs.formatBytes);
      } else {
        // jTDS flags its NULL output 0x01, without NULL_ALLOWED.
        expect(ours.formats).toEqual(
          theirs.formats.map((f) => (f.status === ParamStatus.RETURN ? { ...f, status: 0x21 } : f)),
        );
      }
      await conn.close();
    },
  );
});
