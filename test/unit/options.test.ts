// Unknown option names are refused (README "Errors"): a misspelling such
// as `timeoutMS` would otherwise turn a timeout off without a word.

import { describe, expect, it } from 'vitest';
import type { ConnectOptions } from '../../src/config.ts';
import { resolveConfig } from '../../src/config.ts';
import { connect } from '../../src/connection.ts';
import { createPool, type PoolOptions } from '../../src/pool.ts';
import { optionsFrom } from '../../src/url.ts';
import { open, rejection, scripted } from '../helpers/connections.ts';
import { doneBytes } from '../helpers/tokens.ts';

describe('unknown options', () => {
  it('connect() and createPool() refuse them, suggesting the right spelling', async () => {
    const base = { host: 'h', user: 'u' };
    expect(() => resolveConfig({ ...base, connectTimeoutMS: 5 } as never)).toThrow(
      new TypeError('options has no option connectTimeoutMS: did you mean connectTimeoutMs?'),
    );
    expect(() => resolveConfig({ ...base, colour: 'red' } as never)).toThrow(
      /^options has no option colour: it takes host, port, user/,
    );
    expect(() => resolveConfig({ ...base, session: { ansiNulls: true } } as never)).toThrow(
      /session has no option ansiNulls: did you mean ansiNull\?/,
    );
    // A pool option is a pool's only.
    expect(() => resolveConfig({ ...base, max: 5 } as never)).toThrow(/has no option max/);
    expect(() => createPool({ ...base, maxSize: 5 } as never)).toThrow(/has no option maxSize/);
    expect(() => createPool({ ...base, max: 5, acquireTimeoutMs: 1 })).not.toThrow();
    await expect(connect({ ...base, requestTimeout: 5 } as never)).rejects.toThrow(TypeError);
  });

  it('lets an unknown option be when its value is undefined', () => {
    expect(() => resolveConfig({ host: 'h', user: 'u', other: undefined } as never)).not.toThrow();
  });

  it('each request refuses them before anything is sent', async () => {
    const conn = await open(scripted(() => [doneBytes('le')]));
    const bad = { timeoutMS: 100 } as never;
    for (const call of [
      () => conn.query('select 1', [], bad),
      () => conn.execute('select 1', [], bad).collect(),
      () => conn.executeMany('insert t values (?)', [[1]], bad),
      () => conn.callProcedure('p', [], bad),
      () => conn.ping(bad),
      () => conn.commit(bad),
      () => conn.beginTransaction(bad),
      () => conn.rollback(bad),
      () => conn.prepare('select 1', bad),
      () => conn.transaction(async () => {}, bad),
    ]) {
      const error = await rejection(call());
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toMatch(/^options has no option timeoutMS: /);
    }
    // Each method's own options are fine.
    await conn.callProcedure('p', [], { recompile: true, timeoutMs: 100 });
    await conn.rollback({ savepoint: undefined, timeoutMs: 100 });
    expect(
      (await rejection(conn.query('select 1', [], { recompile: true } as never))).message,
    ).toMatch(/has no option recompile/);
    await conn.close();
  });

  it('the pool refuses them too', async () => {
    const pool = createPool({ host: 'h', user: 'u' });
    expect(await rejection(pool.query('select 1', [], { timeoutMS: 1 } as never))).toBeInstanceOf(
      TypeError,
    );
    expect(await rejection(pool.acquire({ signl: undefined, x: 1 } as never))).toBeInstanceOf(
      TypeError,
    );
    expect(
      await rejection(pool.transaction(async () => {}, { isolation: 1 } as never)),
    ).toBeInstanceOf(TypeError);
    await pool.end();
  });
});

describe('connect(url, options)', () => {
  it('takes options after a URL, which win over it', async () => {
    const pool = createPool('sybase://u@127.0.0.1:1?appName=url', { max: 3, appName: 'mine' });
    await pool.end();
    expect(() => createPool('sybase://u@h', { maxSize: 3 } as never)).toThrow(
      /has no option maxSize/,
    );
    await expect(connect('sybase://u@h', { packetSize: 1 })).rejects.toThrow(/packetSize/);
  });

  it('keeps what the URL sets for an option given as undefined', () => {
    expect(optionsFrom('sybase://u:pw@h', { password: undefined, appName: 'a' })).toEqual({
      host: 'h',
      user: 'u',
      password: 'pw',
      appName: 'a',
    });
  });

  it('still takes options that may be a URL or an object (a union)', () => {
    const either = (x: ConnectOptions | string): Promise<unknown> => connect(x);
    const pool = (x: PoolOptions | URL) => createPool(x);
    expect(typeof either).toBe('function');
    expect(typeof pool).toBe('function');
  });

  it('refuses a second argument after options', async () => {
    await expect(
      connect({ host: 'h', user: 'u' } as never, { appName: 'x' } as never),
    ).rejects.toThrow(/goes with a connection URL only/);
    expect(() => createPool({ host: 'h', user: 'u' } as never, { max: 1 } as never)).toThrow(
      /goes with a connection URL only/,
    );
  });
});
