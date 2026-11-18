// When the connection fails under a live server (M6.3): the session killed
// by an administrator, and the link cut part-way through a response, with
// a FIN or a reset. The request in flight and every request queued behind
// it fail, the connection closes and says why, and nothing hangs.

import { createServer, type Server, type Socket, connect as tcpConnect } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { type AseError, type Connection, type ConnectOptions, connect } from '../../src/index.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database, saPassword } = serverConfig;
const AS_TEST_USER: ConnectOptions = { host, port, user, password, database };

const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((step) => step()));
});

async function connection(options: Partial<ConnectOptions> = {}): Promise<Connection> {
  const conn = await connect({ ...AS_TEST_USER, ...options });
  cleanup.push(() => conn.close());
  return conn;
}

/** Every 'close' event the connection emits, with its error. */
function closes(conn: Connection): (AseError | undefined)[] {
  const heard: (AseError | undefined)[] = [];
  conn.on('close', (error) => heard.push(error));
  return heard;
}

/** What `promise` rejects with; fails the test when it resolves. */
async function rejection(promise: Promise<unknown>): Promise<AseError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(Error);
  return error as AseError;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** How many rows {@link ROWS} returns, on 16.0 and 15.7 alike. */
const ROW_COUNT = 1_000_000;

/**
 * A million rows of about 60 bytes: far more than the socket buffers hold,
 * so the server is still sending when the test cuts it off.
 */
const ROWS =
  "select a.number as a, b.number as b, c.number as c, 'padding, padding' as filler " +
  'from master..spt_values a, master..spt_values b, master..spt_values c ' +
  "where a.type = 'P' and b.type = 'P' and c.type = 'P' " +
  'and a.number < 100 and b.number < 100 and c.number < 100';

/** Kills `spid` from a connection of its own, as `sa`. */
async function kill(spid: number): Promise<void> {
  const sa = await connection({ user: 'sa', password: saPassword, database: 'master' });
  await sa.query(`kill ${spid}`);
}

describeIntegration('a session killed by an administrator', () => {
  it('during a waitfor: ECLOSED for it and the requests queued, the close event, ECLOSED after', async () => {
    const conn = await connection();
    const heard = closes(conn);
    // Handled from the start: the connection may close before kill() returns.
    const inFlight = rejection(conn.query("waitfor delay '00:01:00'"));
    const queued = [conn.query('select 1'), conn.ping(), conn.execute('select 2').collect()].map(
      rejection,
    );
    await sleep(300);
    const started = Date.now();
    await kill(conn.spid);

    // ASE closes the connection without a word (LIVE: no message, a FIN).
    const error = await inFlight;
    expect(error.code).toBe('ECLOSED');
    expect(Date.now() - started).toBeLessThan(5000);
    for (const request of queued) {
      expect(await request).toMatchObject({ code: 'ECLOSED', cause: error });
    }
    expect(conn.state).toBe('closed');
    expect(heard).toEqual([error]);
    expect(await rejection(conn.query('select 3'))).toMatchObject({ code: 'ECLOSED' });
  });

  it('while it streams a result: the rows received, then ECLOSED (not EPROTOCOL)', async () => {
    const conn = await connection();
    const heard = closes(conn);
    const execution = conn.execute<{ a: number }>(ROWS, [], { highWaterMark: 10 });
    const queued = rejection(conn.query('select 1'));
    let rows = 0;
    let thrown: unknown;
    try {
      for await (const event of execution) {
        if (event.kind !== 'row') continue;
        rows += 1;
        if (rows === 100) {
          // The server is mid-response, waiting on TCP's window.
          await kill(conn.spid);
          await sleep(300);
        }
      }
    } catch (error) {
      thrown = error;
    }
    expect(rows).toBeGreaterThanOrEqual(100);
    expect(rows).toBeLessThan(ROW_COUNT);
    // Cut part-way through a packet or a message: a disconnect.
    expect(thrown).toMatchObject({ code: 'ECLOSED' });
    expect(await queued).toMatchObject({ code: 'ECLOSED', cause: thrown });
    expect(heard).toEqual([thrown]);
  });
});

/**
 * A TCP proxy in front of the server whose link to the client can be cut:
 * `finMidResponse()` passes on only the first half of the next chunk the
 * server sends, then closes the client's side with a FIN; `reset()` resets
 * the client's side at once.
 */
async function cuttingProxy(): Promise<{
  port: number;
  finMidResponse: () => void;
  reset: () => void;
}> {
  let armed = false;
  const links: [client: Socket, upstream: Socket][] = [];
  const server: Server = createServer((client) => {
    const upstream = tcpConnect({ host, port });
    links.push([client, upstream]);
    client.on('data', (chunk) => upstream.write(chunk));
    upstream.on('data', (chunk: Buffer) => {
      if (!armed) {
        client.write(chunk);
        return;
      }
      armed = false;
      client.write(chunk.subarray(0, chunk.length >> 1), () => {
        client.end();
        upstream.destroy();
      });
    });
    for (const socket of [client, upstream]) {
      socket.on('error', () => {});
      socket.on('close', () => {
        client.destroy();
        upstream.destroy();
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => {
    for (const link of links) for (const socket of link) socket.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return {
    port: address.port,
    finMidResponse: () => {
      armed = true;
    },
    reset: () => {
      for (const [client, upstream] of links) {
        client.resetAndDestroy();
        upstream.destroy();
      }
    },
  };
}

describeIntegration('the link cut', () => {
  it('by a FIN part-way through a response: ECLOSED for the request and the queue', async () => {
    const proxy = await cuttingProxy();
    const conn = await connection({ host: '127.0.0.1', port: proxy.port });
    const heard = closes(conn);
    // The link works.
    expect((await conn.query('select 1 as one')).rows).toEqual([{ one: 1 }]);

    proxy.finMidResponse();
    const inFlight = rejection(conn.query(ROWS));
    const queued = rejection(conn.query('select 2'));
    const error = await inFlight;
    expect(error.code, error.message).toBe('ECLOSED');
    expect(error.message).toMatch(/^the server closed the connection part-way through a message/);
    expect(await queued).toMatchObject({ code: 'ECLOSED', cause: error });
    expect(conn.state).toBe('closed');
    expect(heard).toEqual([error]);
  });

  it('by a reset while the server works: ESOCKET for the request, ECLOSED for the queue', async () => {
    // A reset right behind data reads as a plain end on Linux (LIVE): the
    // driver then sees ECLOSED, as for a FIN. With nothing in transit it
    // is ECONNRESET.
    const proxy = await cuttingProxy();
    const conn = await connection({ host: '127.0.0.1', port: proxy.port });
    const heard = closes(conn);
    const inFlight = rejection(conn.query("waitfor delay '00:01:00'"));
    const queued = rejection(conn.query('select 2'));
    await sleep(200);
    proxy.reset();
    const error = await inFlight;
    expect(error.code, error.message).toBe('ESOCKET');
    expect(error.message).toMatch(/ECONNRESET/);
    expect(await queued).toMatchObject({ code: 'ECLOSED', cause: error });
    expect(conn.state).toBe('closed');
    expect(heard).toEqual([error]);
  });
});
