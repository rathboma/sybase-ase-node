// `conn.execute()` (M6.1, docs/research/ecosystem.md §2.4, §4.3) against a
// scripted server: events as the packets arrive, backpressure on the
// socket, the request queue, leaving the loop early, cancel (what it does
// on the wire is in cancel.test.ts), and `errors: 'report'`.

import { describe, expect, it } from 'vitest';
import { ServerError } from '../../src/errors.ts';
import { DoneStatus } from '../../src/protocol/tokens/done.ts';
import type { ResultEvent, Row } from '../../src/result.ts';
import { open, rejection, scripted, sent, sqlOf } from '../helpers/connections.ts';
import { type ClientMessage, serverMessage } from '../helpers/fake-server.ts';
import {
  doneBytes,
  eedBytes,
  type ResultColumn,
  returnStatusBytes,
  rowBytes,
  rowFmt2Bytes,
} from '../helpers/tokens.ts';

const { MORE, COUNT, ERROR } = DoneStatus;
const A: ResultColumn[] = [{ name: 'a', type: 'int' }];

/** `select a`, `rows` rows (1, 2, ...), then DONE(COUNT) with `status`. */
function select(rows: number, status = 0): Buffer[] {
  return [
    rowFmt2Bytes('le', A),
    ...Array.from({ length: rows }, (_, i) => rowBytes('le', A, [i + 1])),
    doneBytes('le', status | COUNT, rows),
  ];
}

const raiserror = eedBytes('le', { number: 50000, severity: 16, message: 'boom', line: 1 });

/** Answers `select <n>` with n rows, anything else with a DONE. */
function rowsServer() {
  return scripted((sql) => {
    const match = /^select (\d+)$/.exec(sql);
    return match === null ? [doneBytes('le')] : select(Number(match[1]));
  });
}

/** The SQL of every request after the setup batch, in order. */
function requests(messages: readonly ClientMessage[]): (string | undefined)[] {
  return messages.slice(2).map((m) => sqlOf(m, 'le', true));
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('execute()', () => {
  it('streams the events of the response, in order', async () => {
    const server = scripted(() => [
      ...select(2, MORE),
      eedBytes('le', { number: 0, severity: 10, message: 'hi' }),
      doneBytes('le', MORE),
      returnStatusBytes('le', 3),
      ...select(1),
    ]);
    const conn = await open(server);
    const events: ResultEvent<Row>[] = [];
    for await (const event of conn.execute("select 1 print 'hi' exec p")) events.push(event);
    expect(events.map((e) => e.kind)).toEqual([
      'columns',
      'row',
      'row',
      'done',
      'message',
      'done',
      'returnStatus',
      'columns',
      'row',
      'done',
    ]);
    expect(events[2]).toEqual({ kind: 'row', resultSet: 0, row: { a: 2 } });
    expect(events[8]).toEqual({ kind: 'row', resultSet: 1, row: { a: 1 } });
    expect(events.at(-1)).toEqual({
      kind: 'done',
      token: 'DONE',
      rowCount: 1,
      more: false,
      error: false,
      inTransaction: false,
    });
    expect(sqlOf(server.received[2] as ClientMessage)).toBe("select 1 print 'hi' exec p");
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it('rows(), in the row mode asked for', async () => {
    const conn = await open(rowsServer());
    const rows: unknown[][] = [];
    for await (const row of conn.execute('select 3', undefined, { rowMode: 'array' }).rows()) {
      rows.push(row);
    }
    expect(rows).toEqual([[1], [2], [3]]);
    await conn.close();
  });

  it('collect() is query()', async () => {
    const conn = await open(rowsServer());
    const collected = await conn.execute('select 2').collect();
    const queried = await conn.query('select 2');
    expect(collected).toEqual(queried);
    expect(collected.rows).toEqual([{ a: 1 }, { a: 2 }]);
    await conn.close();
  });

  it('stops reading the socket past highWaterMark, and reads again as the rows are taken', async () => {
    const server = rowsServer();
    const conn = await open(server);
    // About 400 rows a 2048-byte packet: 3000 rows are 8 packets.
    const execution = conn.execute('select 3000', undefined, { highWaterMark: 10 });
    await tick();
    await tick();
    expect(server.stream.isPaused()).toBe(true);
    expect(conn.state).toBe('busy');
    let count = 0;
    let pausedAgain = false;
    for await (const _ of execution.rows()) {
      count++;
      if (count % 500 === 0) {
        await tick();
        pausedAgain ||= server.stream.isPaused();
      }
    }
    expect(count).toBe(3000);
    expect(pausedAgain).toBe(true);
    expect(server.stream.isPaused()).toBe(false);
    expect(conn.state).toBe('ready');
    expect((await conn.query('select 1')).rows).toEqual([{ a: 1 }]);
    await conn.close();
  });

  it('close() cancels an execution left unread and paused, and resolves (D50)', async () => {
    const server = rowsServer();
    const conn = await open(server);
    const execution = conn.execute('select 3000', undefined, { highWaterMark: 10 });
    await tick();
    await tick();
    expect(server.stream.isPaused()).toBe(true);
    await conn.close();
    expect(conn.state).toBe('closed');
    expect(sent(server).slice(-3)).toEqual(['ATTN', 'SYNC 1', 'LOGOUT']);
    expect(await rejection(execution.collect())).toMatchObject({
      code: 'ECLOSED',
      message: 'the connection was closed before this execution was read',
    });
  });

  it('close() cancels an execution that pauses only after it was called', async () => {
    const server = rowsServer();
    const conn = await open(server);
    // Queued behind a query: not paused yet when close() is called.
    const first = conn.query('select 1');
    const execution = conn.execute('select 3000', undefined, { highWaterMark: 10 });
    const closed = conn.close();
    expect((await first).rows).toEqual([{ a: 1 }]);
    await closed;
    expect(sent(server).slice(-3)).toEqual(['ATTN', 'SYNC 1', 'LOGOUT']);
    expect(await rejection(execution.collect())).toMatchObject({ code: 'ECLOSED' });
  });

  it('close() waits for an execution that is being read, however slowly', async () => {
    const server = rowsServer();
    const conn = await open(server);
    const execution = conn.execute('select 3000', undefined, { highWaterMark: 10 });
    const iterator = execution.rows()[Symbol.asyncIterator]();
    await iterator.next();
    await tick();
    expect(server.stream.isPaused()).toBe(true);
    const closing = conn.close();
    let count = 1;
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      count++;
      if (count % 500 === 0) await tick();
    }
    expect(count).toBe(3000);
    await closing;
    expect(sent(server).slice(-2)).toEqual(['select 3000', 'LOGOUT']);
  });

  it('close() waits for a running request that is being read', async () => {
    const server = scripted((sql) => (sql === 'slow' ? null : [doneBytes('le')]));
    const conn = await open(server);
    const slow = conn.query('slow');
    while (!sent(server).includes('slow')) await tick();
    let closed = false;
    const closing = conn.close().then(() => {
      closed = true;
    });
    await tick();
    await tick();
    expect(closed).toBe(false);
    server.send(serverMessage(select(3, 0), 2048));
    expect((await slow).rows).toHaveLength(3);
    await closing;
    expect(sent(server).slice(-2)).toEqual(['slow', 'LOGOUT']);
  });

  it('is queued at the call, in order with query()', async () => {
    const server = rowsServer();
    const conn = await open(server);
    const execution = conn.execute('select 2');
    const queried = conn.query('select 1');
    expect((await queried).rows).toEqual([{ a: 1 }]);
    expect(requests(server.received)).toEqual(['select 2', 'select 1']);
    expect((await execution.collect()).rows).toEqual([{ a: 1 }, { a: 2 }]);
    await conn.close();
  });

  it('break: the request is cancelled, then the next request goes', async () => {
    const server = rowsServer();
    const conn = await open(server);
    let seen = 0;
    for await (const _ of conn.execute('select 3000', undefined, { highWaterMark: 5 }).rows()) {
      if (++seen === 2) break;
    }
    expect(seen).toBe(2);
    const next = await conn.query('select 1');
    expect(next.rows).toEqual([{ a: 1 }]);
    // The attention, then the probe that follows a cancel (M6.2, cancel.test.ts).
    expect(requests(server.received)).toEqual([
      'select 3000',
      undefined,
      'select @sybase_ase_node_sync_1',
      'select 1',
    ]);
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it('cancel() of a queued execution: never sent, read as ECANCEL', async () => {
    const server = rowsServer();
    const conn = await open(server);
    const first = conn.execute('select 2');
    const second = conn.execute('select 5');
    await second.cancel();
    expect(await rejection(second.collect())).toMatchObject({ code: 'ECANCEL' });
    expect((await first.collect()).rows).toHaveLength(2);
    expect((await conn.query('select 1')).rows).toHaveLength(1);
    expect(requests(server.received)).toEqual(['select 2', 'select 1']);
    await conn.close();
  });

  it('cancel() in flight resolves once the connection is done with the request', async () => {
    const server = rowsServer();
    const conn = await open(server);
    const execution = conn.execute('select 3000', undefined, { highWaterMark: 1 });
    await tick();
    await execution.cancel();
    expect(conn.state).toBe('ready');
    expect(await rejection(execution.collect())).toMatchObject({ code: 'ECANCEL' });
    expect((await conn.query('select 1')).rows).toHaveLength(1);
    await conn.close();
  });

  it('a server error: a message event, then the loop throws the ServerError', async () => {
    const conn = await open(
      scripted(() => [...select(1, MORE), raiserror, doneBytes('le', ERROR)]),
    );
    const kinds: string[] = [];
    const error = await rejection(
      (async () => {
        for await (const event of conn.execute("select 1 raiserror 50000 'boom'")) {
          kinds.push(event.kind);
        }
      })(),
    );
    expect(kinds).toEqual(['columns', 'row', 'done', 'message', 'done']);
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ number: 50000 });
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it('what is wrong with the call is thrown when it is read, and nothing is sent', async () => {
    const server = rowsServer();
    const conn = await open(server);
    const mismatch = conn.execute('select ?', []);
    expect(await rejection(mismatch.collect())).toMatchObject({ code: 'EPARAM' });
    const badMark = conn.execute('select 1', undefined, { highWaterMark: -1 });
    await expect(badMark.collect()).rejects.toThrow(RangeError);
    const badErrors = conn.execute('select 1', undefined, { errors: 'ignore' as 'report' });
    await expect(badErrors.collect()).rejects.toThrow(/errors must be one of throw, report/);
    const notSql = conn.execute(42 as unknown as string);
    await expect(async () => {
      for await (const _ of notSql) break;
    }).rejects.toThrow(TypeError);
    expect(requests(server.received)).toEqual([]);
    await conn.close();
  });

  it('a connection that closes mid-stream: the events before it, then the error', async () => {
    const server = scripted(() => null);
    const conn = await open(server);
    const execution = conn.execute('select 2');
    await tick();
    // The response's tokens without EOM, then the server goes away.
    const [packet] = serverMessage(select(2), 2048);
    const truncated = Buffer.from(packet as Buffer);
    truncated[1] = 0;
    server.send([truncated], true);
    const kinds: string[] = [];
    const error = await rejection(
      (async () => {
        for await (const event of execution) kinds.push(event.kind);
      })(),
    );
    expect(kinds).toEqual(['columns', 'row', 'row', 'done']);
    // A disconnect, as when ASE closes a killed session's connection mid-send.
    expect(error).toMatchObject({ code: 'ECLOSED', cause: { code: 'EPROTOCOL' } });
    expect(error.message).toMatch(/^the server closed the connection part-way through a message/);
    expect(error.message).toMatch(/inside a message/);
    expect(conn.state).toBe('closed');
  });
});

describe("errors: 'report'", () => {
  it('query() resolves with every result set, the error among the messages', async () => {
    const conn = await open(
      scripted(() => [...select(1, MORE), raiserror, doneBytes('le', MORE | ERROR), ...select(2)]),
    );
    const result = await conn.query("select 1 raiserror 50000 'boom' select 2", undefined, {
      errors: 'report',
    });
    expect(result.resultSets.map((s) => s.rows.length)).toEqual([1, 2]);
    expect(result.messages).toEqual([expect.objectContaining({ number: 50000, severity: 16 })]);
    await expect(conn.query('select 1 raiserror 50000 x select 2')).rejects.toThrow(ServerError);
    await conn.close();
  });

  it('execute(): the loop ends normally', async () => {
    const conn = await open(scripted(() => [raiserror, doneBytes('le', ERROR)]));
    const events: ResultEvent<Row>[] = [];
    for await (const event of conn.execute('raiserror', undefined, { errors: 'report' })) {
      events.push(event);
    }
    expect(events).toEqual([
      { kind: 'message', message: expect.objectContaining({ number: 50000 }) },
      { kind: 'done', token: 'DONE', more: false, error: true, inTransaction: false },
    ]);
    await conn.close();
  });

  it('callProcedure() resolves with the return status and output parameters', async () => {
    const conn = await open(
      scripted(() => [
        raiserror,
        doneBytes('le', MORE | ERROR),
        returnStatusBytes('le', -6),
        doneBytes('le', ERROR),
      ]),
    );
    const result = await conn.callProcedure('p', [1], { errors: 'report' });
    expect(result.returnStatus).toBe(-6);
    expect(result.outputParams).toEqual({});
    expect(result.messages).toHaveLength(1);
    await conn.close();
  });
});
