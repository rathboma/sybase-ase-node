// A caller's AbortSignal is left as it was found: once a connect, a request
// or an acquire has settled, none of the driver's listeners stays on it, so
// a long-lived signal passed to many calls doesn't pile them up (#109).

import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createPool } from '../../src/pool.ts';
import { openWith, scripted } from '../helpers/connections.ts';
import { doneBytes } from '../helpers/tokens.ts';

const listeners = (signal: AbortSignal): number => getEventListeners(signal, 'abort').length;

describe("the caller's signal", () => {
  it('keeps no listener after a connect, a request, a ping or a transaction', async () => {
    const { signal } = new AbortController();
    const server = scripted(() => [doneBytes('le')]);
    const connection = await openWith(server, { signal });
    expect(listeners(signal)).toBe(0);
    await connection.query('update t set a = 1', [], { signal });
    await connection.ping({ signal });
    await connection.execute('update t set a = 2', [], { signal }).collect();
    expect(listeners(signal)).toBe(0);
    await connection.close();
  });

  it('keeps no listener after an acquire or a pooled request', async () => {
    const { signal } = new AbortController();
    const server = scripted(() => [doneBytes('le')]);
    const pool = createPool({ host: 'fake', user: 'u', socket: server.socket, max: 1 });
    const connection = await pool.acquire({ signal });
    expect(listeners(signal)).toBe(0);
    await connection.release();
    await pool.query('update t set a = 1', [], { signal });
    await pool.execute('update t set a = 2', [], { signal }).collect();
    expect(listeners(signal)).toBe(0);
    await pool.end();
  });

  it('keeps no listener after a call that failed', async () => {
    const { signal } = new AbortController();
    await expect(
      openWith(
        scripted(() => null),
        {
          signal,
          socket: () => Promise.reject(new Error('no route')),
        },
      ),
    ).rejects.toMatchObject({ code: 'ECONNECT' });
    expect(listeners(signal)).toBe(0);

    // A request the server never answers, ended by its timeout and a cancel.
    const silent = scripted((sql) => (sql === 'waitfor' ? null : [doneBytes('le')]));
    const connection = await openWith(silent, { signal });
    await expect(connection.query('waitfor', [], { signal, timeoutMs: 20 })).rejects.toMatchObject({
      code: 'ETIMEOUT',
    });
    expect(listeners(signal)).toBe(0);
    await connection.close();

    // An acquire that times out behind a held connection.
    const server = scripted(() => [doneBytes('le')]);
    const pool = createPool({
      host: 'fake',
      user: 'u',
      socket: server.socket,
      max: 1,
      acquireTimeoutMs: 20,
    });
    const held = await pool.acquire();
    await expect(pool.acquire({ signal })).rejects.toMatchObject({ code: 'EPOOL_TIMEOUT' });
    expect(listeners(signal)).toBe(0);
    await held.release();
    await pool.end();
  });
});
