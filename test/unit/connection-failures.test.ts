// When the connection fails (M6.3, ARCHITECTURE "Session layer"): a socket
// error, the server closing the connection mid-response or while idle, a
// response that isn't TDS. The request in flight fails with why, every
// request queued behind it fails with ECLOSED (why as its cause), the
// connection is closed and says so once, and nothing is sent after.

import { describe, expect, it } from 'vitest';
import type { Connection } from '../../src/connection.ts';
import type { AseError } from '../../src/errors.ts';
import { DoneStatus } from '../../src/protocol/tokens/done.ts';
import type { ResultEvent, Row } from '../../src/result.ts';
import { open, openWith, rejection, scripted, sent } from '../helpers/connections.ts';
import { type FakeServer, serverMessage } from '../helpers/fake-server.ts';
import { doneBytes, type ResultColumn, rowBytes, rowFmt2Bytes } from '../helpers/tokens.ts';

const { COUNT } = DoneStatus;
const A: ResultColumn[] = [{ name: 'a', type: 'int' }];

/** `select a`, `rows` rows (1, 2, ...), then DONE(COUNT). */
function select(rows: number): Buffer[] {
  return [
    rowFmt2Bytes('le', A),
    ...Array.from({ length: rows }, (_, i) => rowBytes('le', A, [i + 1])),
    doneBytes('le', COUNT, rows),
  ];
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Waits until the server has received `count` messages (the login and setup are two). */
async function received(server: FakeServer, count: number): Promise<void> {
  while (server.received.length < count) await tick();
}

/** Every 'close' event the connection emits, with its error. */
function closes(conn: Connection): (AseError | undefined)[] {
  const heard: (AseError | undefined)[] = [];
  conn.on('close', (error) => heard.push(error));
  return heard;
}

/** The server never answers `waitfor`, and answers anything else with a DONE. */
function silentOnWaitfor(): FakeServer {
  return scripted((sql) => (sql.startsWith('waitfor') ? null : [doneBytes('le')]));
}

describe('a socket error', () => {
  it('fails the request in flight with ESOCKET, and every queued one with ECLOSED', async () => {
    const server = silentOnWaitfor();
    const conn = await open(server);
    const heard = closes(conn);
    const inFlight = conn.query("waitfor delay '00:01:00'");
    // Handled from the start: they fail as soon as the connection closes.
    const queued = [
      conn.query('select 1'),
      conn.execute('select 2').collect(),
      conn.callProcedure('sp_who'),
      conn.ping(),
    ].map(rejection);
    await received(server, 3);
    server.stream.destroy(new Error('read ECONNRESET'));

    const error = await rejection(inFlight);
    expect(error).toMatchObject({ code: 'ESOCKET', message: /read ECONNRESET/ });
    for (const request of queued) {
      const late = await request;
      expect(late).toMatchObject({ code: 'ECLOSED', cause: error });
      expect(late.message).toBe(`the connection is closed: ${error.message}`);
    }
    expect(conn.state).toBe('closed');
    expect(heard).toEqual([error]);
    // Nothing was sent after the request in flight.
    expect(sent(server)).toEqual(["waitfor delay '00:01:00'"]);

    // Later requests too, and close() is a no-op.
    expect(await rejection(conn.query('select 3'))).toMatchObject({
      code: 'ECLOSED',
      cause: error,
    });
    await conn.close();
    expect(heard).toEqual([error]);
  });

  it('while a cancel waits for its acknowledgement: ESOCKET, and no ECANCEL_TIMEOUT after', async () => {
    const server = scripted((sql) => (sql.startsWith('waitfor') ? null : [doneBytes('le')]), {
      attention: () => [],
    });
    const conn = await openWith(server, { cancelTimeoutMs: 300 });
    const heard = closes(conn);
    const controller = new AbortController();
    const request = conn.query("waitfor delay '00:01:00'", undefined, {
      signal: controller.signal,
    });
    await received(server, 3);
    controller.abort();
    await received(server, 4);
    expect(conn.state).toBe('cancelling');
    server.stream.destroy(new Error('read ECONNRESET'));
    expect(await rejection(request)).toMatchObject({ code: 'ESOCKET' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(heard.map((error) => error?.code)).toEqual(['ESOCKET']);
  });
});

describe('the server closing the connection', () => {
  it('between messages: ECLOSED for the request in flight and those queued', async () => {
    const server = silentOnWaitfor();
    const conn = await open(server);
    const heard = closes(conn);
    const inFlight = conn.query("waitfor delay '00:01:00'");
    const queued = rejection(conn.query('select 1'));
    await received(server, 3);
    server.send([], true);
    const error = await rejection(inFlight);
    expect(error).toMatchObject({ code: 'ECLOSED', message: 'the server closed the connection' });
    expect(await queued).toMatchObject({ code: 'ECLOSED', cause: error });
    expect(heard).toEqual([error]);
  });

  // The first packet of a response, then 20 bytes of the second (a packet
  // cut short), or nothing more (a message without its last packets).
  it.each([
    ['packet', 20],
    ['message', 0],
  ])('part-way through a %s: ECLOSED, not EPROTOCOL (a killed session, LIVE)', async (_, keep) => {
    const server = silentOnWaitfor();
    const conn = await open(server);
    const heard = closes(conn);
    const inFlight = conn.query('waitfor rows');
    const queued = rejection(conn.query('select 1'));
    await received(server, 3);
    const packets = serverMessage(select(200), 512);
    expect(packets.length).toBeGreaterThan(2);
    const cut = keep === 0 ? [] : [(packets[1] as Buffer).subarray(0, keep)];
    server.send([packets[0] as Buffer, ...cut], true);

    const error = await rejection(inFlight);
    expect(error).toMatchObject({ code: 'ECLOSED', cause: { code: 'EPROTOCOL' } });
    expect(error.message).toMatch(/^the server closed the connection part-way through a message/);
    expect(await queued).toMatchObject({ code: 'ECLOSED', cause: error });
    expect(heard).toEqual([error]);
    expect(conn.state).toBe('closed');
  });

  it('while a streamed result is paused: its events first, then ECLOSED, then the queue', async () => {
    const server = silentOnWaitfor();
    const conn = await open(server);
    const heard = closes(conn);
    const execution = conn.execute('waitfor rows', [], { highWaterMark: 1 });
    const queued = rejection(conn.query('select 1'));
    await received(server, 3);
    const packets = serverMessage(select(300), 512);
    server.send(packets.slice(0, -1), true);
    await tick();
    await tick();
    // The reader hasn't read: the end waits behind the packets held.
    expect(conn.state).toBe('busy');
    expect(heard).toEqual([]);

    const rows: unknown[] = [];
    let thrown: unknown;
    try {
      for await (const event of execution as AsyncIterable<ResultEvent<Row>>) {
        if (event.kind === 'row') rows.push(event.row.a);
      }
    } catch (error) {
      thrown = error;
    }
    expect(rows.length).toBeGreaterThan(200);
    expect(rows).toEqual(Array.from({ length: rows.length }, (_, i) => i + 1));
    expect(thrown).toMatchObject({ code: 'ECLOSED', cause: { code: 'EPROTOCOL' } });
    expect(await queued).toMatchObject({ code: 'ECLOSED', cause: thrown });
    expect(heard).toEqual([thrown]);
  });

  it('while idle: the close event, then ECLOSED for every call', async () => {
    const server = silentOnWaitfor();
    const conn = await open(server);
    const heard = closes(conn);
    server.send([], true);
    await new Promise((resolve) => conn.once('close', resolve));
    expect(heard).toEqual([expect.objectContaining({ code: 'ECLOSED' })]);
    expect(conn.state).toBe('closed');
    const later = await rejection(conn.query('select 1'));
    expect(later).toMatchObject({ code: 'ECLOSED', cause: heard[0] });
    expect(await rejection(conn.ping())).toMatchObject({ code: 'ECLOSED' });
    await conn.close();
  });
});

describe('a response that is not TDS', () => {
  it('EPROTOCOL for the request in flight; the connection is destroyed and never used again', async () => {
    const server = silentOnWaitfor();
    const conn = await open(server);
    const heard = closes(conn);
    const inFlight = conn.query('waitfor junk');
    const queued = rejection(conn.query('select 1'));
    await received(server, 3);
    // A ROWFMT2 that claims more bytes than it holds, then DONE: inside one message.
    const bad = rowFmt2Bytes('le', A);
    bad.writeUInt32LE(bad.readUInt32LE(1) - 3, 1);
    server.send(serverMessage([bad, doneBytes('le')]));

    const error = await rejection(inFlight);
    expect(error).toMatchObject({ code: 'EPROTOCOL' });
    expect(await queued).toMatchObject({ code: 'ECLOSED', cause: error });
    expect(heard).toEqual([error]);
    expect(server.stream.destroyed).toBe(true);
    expect(sent(server)).toEqual(['waitfor junk']);
  });

  it('a queued request whose values could never be sent still fails with ECLOSED', async () => {
    const server = silentOnWaitfor();
    const conn = await open(server);
    const inFlight = conn.query("waitfor delay '00:01:00'");
    // A bigint goes as INTN(8), which this server doesn't grant: EPARAM, were the connection open.
    const queued = rejection(conn.query('select ?', [1n]));
    await received(server, 3);
    conn.destroy();
    expect(await rejection(inFlight)).toMatchObject({ code: 'ECLOSED' });
    expect(await queued).toMatchObject({
      code: 'ECLOSED',
      message: 'the connection is closed',
    });
    // As it is on an open connection.
    const other = await open(silentOnWaitfor());
    expect(await rejection(other.query('select ?', [1n]))).toMatchObject({ code: 'EPARAM' });
    other.destroy();
  });

  it('no row for select @@client_csname (noexec, parseonly): the charset stays, the connection too', async () => {
    // Under `set noexec on` ASE runs nothing, and answers with a bare DONE (LIVE).
    const server = scripted(() => [doneBytes('le')]);
    const conn = await open(server);
    const heard = closes(conn);
    expect(
      (await conn.query("select name from sysobjects where name = 'char_convert'")).rows,
    ).toEqual([]);
    expect(sent(server).at(-1)).toBe('select @@client_csname');
    expect(conn.charset).toBe('utf8');
    expect(conn.state).toBe('ready');
    expect(heard).toEqual([]);
    await conn.close();
  });
});

describe('bytes the server sends with no request in flight', () => {
  it('right behind a response: EPROTOCOL, not the start of the next answer', async () => {
    const server = scripted((sql) => (sql === 'select 1' ? null : [doneBytes('le')]));
    const conn = await open(server);
    const heard = closes(conn);
    const first = rejection(conn.query('select 1'));
    const next = rejection(conn.query('select 2'));
    await received(server, 3);
    // A whole response, then a byte: the start of a header that never ends.
    const [packet] = serverMessage([doneBytes('le')]);
    server.send([Buffer.concat([packet as Buffer, Buffer.from([0x04])])]);
    const error = await first;
    expect(error).toMatchObject({ code: 'EPROTOCOL', message: /1 byte.* after the response/ });
    expect(await next).toMatchObject({ code: 'ECLOSED', cause: error });
    expect(heard).toEqual([error]);
    expect(sent(server)).toEqual(['select 1']);
  });

  it('while idle, short of a packet: EPROTOCOL at the next request, which is never sent', async () => {
    const server = silentOnWaitfor();
    const conn = await open(server);
    const heard = closes(conn);
    server.send([Buffer.from([0x04, 0x01, 0x00])]);
    await tick();
    await tick();
    const error = await rejection(conn.query('select 1'));
    expect(error).toMatchObject({ code: 'ECLOSED', cause: { code: 'EPROTOCOL' } });
    expect((error.cause as Error).message).toMatch(/3 bytes with no request in flight/);
    expect(heard).toEqual([error.cause]);
    expect(sent(server)).toEqual([]);
  });
});
