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
});
