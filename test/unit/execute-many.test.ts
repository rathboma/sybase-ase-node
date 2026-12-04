// `conn.executeMany()` (docs/protocol/03 §2.1, §2.3): against a scripted
// server, and against the responses ASE 16.0 and 15.7 sent the driver
// (test/fixtures/captures/driver/execute-many-*), which the replay answers
// only when the driver sends the very bytes it sent then.

import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { describe, expect, expectTypeOf, it, onTestFinished } from 'vitest';
import type { Connection } from '../../src/connection.ts';
import type { QueryTraceContext } from '../../src/diagnostics.ts';
import { ServerError } from '../../src/errors.ts';
import { CANONICAL_CAPABILITIES, RequestCapability } from '../../src/protocol/capabilities.ts';
import { PacketType } from '../../src/protocol/packet.ts';
import { DoneStatus } from '../../src/protocol/tokens/done.ts';
import { EedStatus } from '../../src/protocol/tokens/eed.ts';
import type { BatchResult } from '../../src/result.ts';
import { BATCH_REQUEST_BYTES } from '../../src/session/session.ts';
import { DataType } from '../../src/types/datatypes.ts';
import { sqlTypes as sql } from '../../src/types/param-types.ts';
import {
  open,
  rejection,
  replay,
  type ScriptedLogin,
  scripted,
  sent,
  syncAnswer,
} from '../helpers/connections.ts';
import type { ClientMessage, FakeServer } from '../helpers/fake-server.ts';
import { splitBatchRequest } from '../helpers/params.ts';
import { doneBytes, eedBytes } from '../helpers/tokens.ts';

const { MORE, COUNT, ERROR } = DoneStatus;

/** The server grants what the driver asks for, as ASE 16 does. */
const granted: ScriptedLogin = { capabilities: CANONICAL_CAPABILITIES };

/** The batch requests the server got, taken apart. */
function batchRequests(server: FakeServer) {
  return server.received
    .filter((m: ClientMessage) => m.type === PacketType.NORMAL && m.payload[5] === 0x05)
    .map((m) => splitBatchRequest(m.payload, 'le'));
}

/** DONE(MORE|COUNT, 1) for each row of the request, the last one final. */
function allRun(message: ClientMessage): Buffer[] {
  const rows = splitBatchRequest(message.payload, 'le').rows.length;
  return Array.from({ length: rows }, (_, i) =>
    doneBytes('le', (i < rows - 1 ? MORE : 0) | COUNT, 1),
  );
}

/** Answers every batch with each row run, and anything else with a DONE. */
function batchServer(options: ScriptedLogin = granted): FakeServer {
  return scripted(
    (_, message) => (message.payload[5] === 0x05 ? allRun(message) : [doneBytes('le')]),
    options,
  );
}

describe('executeMany()', () => {
  it('sends one LANGUAGE (status 0x05), one PARAMFMT and a PARAMS per row; a count per row', async () => {
    const server = batchServer();
    const conn = await open(server);
    const result = await conn.executeMany('insert t (a, b) values (?, ?)', [
      [1, 'x'],
      [2 ** 40, null],
      [3, 'y'.repeat(300)],
    ]);
    expect(result).toEqual({
      resultSets: [],
      rows: [],
      rowCounts: [1, 1, 1],
      rowsRun: 3,
      rowErrors: [],
      messages: [],
    });
    const [request, ...more] = batchRequests(server);
    expect(more).toEqual([]);
    expect(request?.status).toBe(0x05);
    expect(request?.text.toString('utf8')).toBe('insert t (a, b) values (@p1, @p2)');
    // One format wide enough for every row.
    expect(request?.formats.map((f) => [f.name, f.dataType, f.length])).toEqual([
      ['@p1', DataType.INTN, 8],
      ['@p2', DataType.LONGCHAR, 0x7fff_ffff],
    ]);
    expect(request?.rows).toEqual([
      [1n, 'x'],
      [2n ** 40n, null],
      [3n, 'y'.repeat(300)],
    ]);
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it(':name placeholders, the same names in every row', async () => {
    const server = batchServer();
    const conn = await open(server);
    await conn.executeMany('update t set a = :a where id = :id or :a is null', [
      { id: 1, a: 'x' },
      { a: null, id: 2 },
    ]);
    const [request] = batchRequests(server);
    expect(request?.text.toString('utf8')).toBe(
      'update t set a = @p1 where id = @p2 or @p1 is null',
    );
    expect(request?.rows).toEqual([
      ['x', 1],
      [null, 2],
    ]);
    await conn.close();
  });

  it('no rows: resolves at once, sending nothing', async () => {
    const server = batchServer();
    const conn = await open(server);
    expect(await conn.executeMany('insert t values (?)', [])).toMatchObject({
      rowCounts: [],
      rowsRun: 0,
    });
    expect(sent(server)).toEqual([]);
    await conn.close();
  });

  it('rejects before sending anything, naming the row; the connection stays usable', async () => {
    const server = batchServer();
    const conn = await open(server);
    const failure = async (promise: Promise<unknown>) => {
      const error = await rejection(promise);
      return error;
    };
    const eparam = async (rows: unknown[], text = 'insert t values (?, ?)') => {
      const error = await failure(conn.executeMany(text, rows as never));
      expect(error).toMatchObject({ code: 'EPARAM' });
      return error.message;
    };
    expect(await eparam([[1, 2], [1]])).toMatch(
      /^row 1: the SQL has 2 \? placeholders but 1 value/,
    );
    expect(await eparam([[1, 2], { a: 1 }])).toMatch(/^row 1: .*:name|^row 1: /);
    expect(
      await eparam([
        [1, 2],
        [3, Number.NaN],
      ]),
    ).toMatch(/^row 1, parameter \?2: /);
    expect(
      await eparam([
        [1, 'x'],
        [2, 3],
      ]),
    ).toMatch(/^parameter \?2: row 0 sends it as VARCHAR/);
    expect(await eparam([[1, 'x'.repeat(20_000)]])).toMatch(/^row 0, parameter \?2: .*BLOB/);
    expect(await eparam([[1, { type: sql.Int, value: 1, output: true }]])).toMatch(
      /^row 0: parameter \?2: output parameters/,
    );
    expect(await eparam([[]], 'insert t values (1)')).toMatch(
      /^row 0: the SQL has no placeholders/,
    );
    expect(await failure(conn.executeMany('x', 'nope' as never))).toBeInstanceOf(TypeError);
    expect(await failure(conn.executeMany(5 as never, []))).toBeInstanceOf(TypeError);
    expect(await failure(conn.executeMany('insert t values (?)', [5 as never]))).toBeInstanceOf(
      TypeError,
    );
    expect(sent(server)).toEqual([]);
    expect((await conn.executeMany('insert t values (?)', [[1]])).rowCounts).toEqual([1]);
    await conn.close();
  });

  it("is EPARAM when the server didn't grant batched parameters (request capability 99)", async () => {
    const capabilities = {
      request: new Set(
        [...CANONICAL_CAPABILITIES.request].filter((b) => b !== RequestCapability.REQ_LANG_BATCH),
      ),
      response: CANONICAL_CAPABILITIES.response,
    };
    const server = batchServer({ capabilities });
    const conn = await open(server);
    const error = await rejection(conn.executeMany('insert t values (?)', [[1]]));
    expect(error).toMatchObject({ code: 'EPARAM' });
    expect(error.message).toMatch(/capability 99 \(REQ_LANG_BATCH\)/);
    expect(sent(server)).toEqual([]);
    await conn.close();
  });

  it('a failed row rejects with a ServerError: the first error, its row, the batch as partial', async () => {
    const server = scripted(
      () => [
        doneBytes('le', MORE | COUNT, 1),
        eedBytes('le', { number: 2601, severity: 16, message: 'dup', status: EedStatus.FOLLOWS }),
        doneBytes('le', MORE, 0, { tranState: 0 }),
        eedBytes('le', { number: 3621, severity: 10, message: 'Command has been aborted.' }),
        doneBytes('le', MORE | ERROR | COUNT, 0, { tranState: 3 }),
        doneBytes('le', COUNT, 1),
      ],
      granted,
    );
    const conn = await open(server);
    const rows = [[1], [1], [2]];
    const error = await rejection(conn.executeMany('insert t values (?)', rows));
    expect(error).toBeInstanceOf(ServerError);
    const partial = (error as ServerError).partial as BatchResult;
    expect(error).toMatchObject({ number: 2601, row: 1, message: 'dup' });
    expect(partial).toMatchObject({ rowCounts: [1, 0, 1], rowsRun: 3 });
    expect(partial.rowErrors.map((e) => [e.row, e.error.number])).toEqual([[1, 2601]]);
    expect((error as ServerError).messages.map((m) => m.number)).toEqual([2601, 3621]);
    // errors: 'report' resolves with the same.
    const report = await conn.executeMany('insert t values (?)', rows, { errors: 'report' });
    expect(report).toMatchObject({ rowCounts: [1, 0, 1], rowsRun: 3 });
    expect(report.rowErrors.map((e) => [e.row, e.error.number])).toEqual([[1, 2601]]);
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it('many rows go as several requests, one after the other; row indexes run on', async () => {
    const server = batchServer();
    const conn = await open(server);
    const value = 'x'.repeat(1000);
    const count = Math.ceil((2.5 * BATCH_REQUEST_BYTES) / 1000);
    const rows = Array.from({ length: count }, (_, i) => [i, value]);
    const result = await conn.executeMany('insert t values (?, ?)', rows);
    expect(result.rowCounts).toHaveLength(count);
    expect(result.rowsRun).toBe(count);
    const requests = batchRequests(server);
    expect(requests).toHaveLength(3);
    // One format for all of them, each request's rows under it, in order.
    expect(new Set(requests.map((r) => JSON.stringify(r.formats))).size).toBe(1);
    expect(requests.flatMap((r) => r.rows.map((row) => row[0]))).toEqual(rows.map(([i]) => i));
    for (const r of server.received.filter((m) => m.payload[5] === 0x05)) {
      expect(r.payload.length).toBeLessThan(BATCH_REQUEST_BYTES + 1000);
    }
    await conn.close();
  });

  it('a request that stops short sends no more: the rows after it never run', async () => {
    let batches = 0;
    const server = scripted((_, message) => {
      if (message.payload[5] !== 0x05) return [doneBytes('le')];
      batches += 1;
      // The first request stops at its second row: a conversion error.
      return [
        doneBytes('le', MORE | COUNT, 1),
        eedBytes('le', { number: 249, severity: 16, message: 'bad' }),
        doneBytes('le', ERROR, 0, { tranState: 3 }),
      ];
    }, granted);
    const conn = await open(server);
    const rows = Array.from({ length: 2500 }, (_, i) => [i, 'x'.repeat(1000)]);
    const result = await conn.executeMany('insert t values (?, ?)', rows, { errors: 'report' });
    expect(batches).toBe(1);
    expect(result).toMatchObject({ rowCounts: [1, 0], rowsRun: 2 });
    expect(result.rowErrors.map((e) => [e.row, e.error.number])).toEqual([[1, 249]]);
    // And the connection goes on.
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it('a request of many packets that stops short: the rest of it may be answered, so it resyncs (15.7)', async () => {
    // ASE 15.7 reads what follows the row that stopped the batch as a new
    // request and answers it (3805 "Type '76' not implemented"): a probe goes
    // out, and that answer is dropped up to the probe's.
    const stop = (): Buffer[] => [
      doneBytes('le', MORE | COUNT, 1),
      eedBytes('le', { number: 249, severity: 16, message: 'bad' }),
      doneBytes('le', ERROR, 0, { tranState: 3 }),
    ];
    const server = scripted(
      (sql, message) =>
        message.payload[5] === 0x05
          ? stop()
          : sql === 'select 1'
            ? [doneBytes('le', COUNT, 1)]
            : [doneBytes('le')],
      {
        ...granted,
        // That answer comes before the probe's, so a second probe goes out,
        // as after any stray response (cancel.test.ts); both are answered.
        probe: (n, sql) => [
          ...(n === 0
            ? [
                [
                  eedBytes('le', {
                    number: 3805,
                    severity: 16,
                    message: "Type '76' not implemented.",
                  }),
                  doneBytes('le', ERROR),
                ],
              ]
            : []),
          syncAnswer(sql),
        ],
      },
    );
    const conn = await open(server);
    const rows = Array.from({ length: 10 }, (_, i) => [i, 'x'.repeat(1000)]);
    const result = await conn.executeMany('insert t values (?, ?)', rows, { errors: 'report' });
    expect(result).toMatchObject({ rowCounts: [1, 0], rowsRun: 2 });
    expect(result.rowErrors.map((e) => [e.row, e.error.number])).toEqual([[1, 249]]);
    expect(result.messages.map((m) => m.number)).toEqual([249]);
    expect((await conn.query('select 1')).rowCounts).toEqual([1]);
    expect(sent(server)).toEqual(['insert t values (@p1, @p2)', 'SYNC 1', 'SYNC 2', 'select 1']);
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it('a request of one packet that stops short: no probe', async () => {
    const server = scripted(
      (_, message) =>
        message.payload[5] === 0x05
          ? [
              eedBytes('le', { number: 249, severity: 16, message: 'bad' }),
              doneBytes('le', ERROR, 0, { tranState: 3 }),
            ]
          : [doneBytes('le')],
      granted,
    );
    const conn = await open(server);
    const result = await conn.executeMany('insert t values (?)', [[1], [2]], { errors: 'report' });
    expect(result).toMatchObject({ rowCounts: [0], rowsRun: 1 });
    expect(sent(server)).toEqual(['insert t values (@p1)']);
    await conn.close();
  });

  it('nothing else goes between its requests', async () => {
    const server = batchServer();
    const conn = await open(server);
    const rows = Array.from({ length: 2500 }, (_, i) => [i, 'x'.repeat(1000)]);
    const batch = conn.executeMany('insert t values (?, ?)', rows);
    const after = conn.query('select 1');
    await Promise.all([batch, after]);
    const kinds = server.received.slice(2).map((m) => (m.payload[5] === 0x05 ? 'batch' : 'other'));
    expect(kinds).toEqual(['batch', 'batch', 'batch', 'other']);
    await conn.close();
  });

  it('a signal cancels it between requests: the later ones are never sent', async () => {
    const controller = new AbortController();
    let batches = 0;
    const server = scripted((_, message) => {
      if (message.payload[5] !== 0x05) return [doneBytes('le')];
      batches += 1;
      if (batches === 1) setImmediate(() => controller.abort());
      return allRun(message);
    }, granted);
    const conn = await open(server);
    const rows = Array.from({ length: 2500 }, (_, i) => [i, 'x'.repeat(1000)]);
    const error = await rejection(
      conn.executeMany('insert t values (?, ?)', rows, { signal: controller.signal }),
    );
    expect(error).toMatchObject({ code: 'ECANCEL' });
    expect(batches).toBeLessThan(3);
    expect(conn.state).toBe('ready');
    expect((await conn.executeMany('insert t values (?)', [[1]])).rowCounts).toEqual([1]);
    await conn.close();
  });

  it('is traced as the SQL given, on the query channel', async () => {
    const server = batchServer();
    const conn = await open(server);
    const seen: string[] = [];
    const onStart = (context: unknown) => seen.push((context as QueryTraceContext).sql);
    subscribe('tracing:sybase-ase-node:query:start', onStart);
    onTestFinished(() => {
      unsubscribe('tracing:sybase-ase-node:query:start', onStart);
    });
    await conn.executeMany('insert t values (?)', [[1], [2]]);
    expect(seen).toEqual(['insert t values (?)']);
    await conn.close();
  });

  it('types: rows of arrays or objects, a BatchResult', () => {
    expectTypeOf<Connection['executeMany']>()
      .parameter(1)
      .toEqualTypeOf<readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[]>();
    expectTypeOf<Awaited<ReturnType<Connection['executeMany']>>>().toEqualTypeOf<BatchResult>();
  });
});

describe('executeMany() against the captured responses', () => {
  for (const file of ['driver/execute-many-ase160.jsonl', 'driver/execute-many-ase157.jsonl']) {
    it(`${file}: the same bytes as then, and the rows read as the server ran them`, async () => {
      const { conn } = await replay(file, { password: 'not checked' });
      const report = { errors: 'report' } as const;
      const summary = (r: BatchResult) => [
        r.rowCounts,
        r.rowErrors.map((e) => [e.row ?? null, e.error.number]),
      ];
      await conn.query('create table #t (id int primary key, v varchar(20) null)');
      const run = async (text: string, rows: unknown[][]) =>
        summary(await conn.executeMany(text, rows, report));
      expect(
        await run('insert #t values (?, ?)', [
          [1, 'a'],
          [2, 'b'],
          [3, null],
        ]),
      ).toEqual([[1, 1, 1], []]);
      expect(
        await run('insert #t values (?, ?)', [
          [4, 'd'],
          [1, 'dup'],
          [5, 'e'],
        ]),
      ).toEqual([[1, 0, 1], [[1, 2601]]]);
      expect(await run('insert #t (id) values (convert(int, ?))', [['6'], ['x'], ['7']])).toEqual([
        [1, 0],
        [[1, 249]],
      ]);
      expect(await run('insert #nosuch values (?)', [[1], [2]])).toEqual([[], [[null, 208]]]);
      // In throw mode, a statement that doesn't compile has no row.
      const error = await rejection(
        conn.executeMany('insert #t (nosuchcol) values (?)', [[1], [2]]),
      );
      expect(error).toMatchObject({ number: 207, row: undefined });
      await conn.close();
    });
  }
});
