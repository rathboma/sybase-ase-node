import { hostname } from 'node:os';
import { describe, expect, it } from 'vitest';
import { type ConnectOptions, resolveConfig } from '../../src/config.ts';

const BASE: ConnectOptions = { host: 'db', user: 'u' };

describe('resolveConfig', () => {
  it('fills in the defaults', () => {
    const socket = (): never => {
      throw new Error('unused');
    };
    expect(resolveConfig({ ...BASE })).toEqual({
      host: 'db',
      port: 5000,
      user: 'u',
      password: '',
      passwordEncryption: 'auto',
      database: undefined,
      appName: 'sybase-ase-node',
      hostName: hostname(),
      hostProcess: String(process.pid),
      language: '',
      packetSize: 512,
      textSize: 2_147_483_647,
      quotedIdentifier: true,
      chained: false,
      ansiNull: false,
      init: undefined,
      rowMode: 'object',
      connectTimeoutMs: 15_000,
      signal: undefined,
      socket: undefined,
      byteOrder: 'le',
    });
    expect(resolveConfig({ ...BASE, socket }).socket).toBe(socket);
  });

  it('takes what it is given', () => {
    const signal = new AbortController().signal;
    const config = resolveConfig({
      ...BASE,
      port: 4100,
      password: 'pw',
      passwordEncryption: 'disable',
      database: 'db1',
      appName: 'app',
      clientHostName: 'me',
      language: 'french',
      packetSize: 4096,
      connectTimeoutMs: 0,
      textSize: 65536,
      session: { quotedIdentifier: false, chained: true, ansiNull: true, init: 'set rowcount 5' },
      rowMode: 'array',
      signal,
    });
    expect(config).toMatchObject({
      port: 4100,
      password: 'pw',
      passwordEncryption: 'disable',
      database: 'db1',
      appName: 'app',
      hostName: 'me',
      language: 'french',
      packetSize: 4096,
      connectTimeoutMs: 0,
      textSize: 65536,
      quotedIdentifier: false,
      chained: true,
      ansiNull: true,
      init: 'set rowcount 5',
      rowMode: 'array',
      signal,
    });
  });

  it('treats an empty database or a blank init as none', () => {
    const config = resolveConfig({ ...BASE, database: '', session: { init: ' \n' } });
    expect(config.database).toBeUndefined();
    expect(config.init).toBeUndefined();
  });

  it.each<[string, Partial<ConnectOptions>, RegExp]>([
    ['an empty host', { host: '' }, /host must be/],
    ['a port of 0', { port: 0 }, /port must be an integer from 1 to 65535, not 0/],
    ['a fractional port', { port: 50.5 }, /port must be/],
    ['a packet size under 512', { packetSize: 256 }, /packetSize must be an integer from 512/],
    ['a negative timeout', { connectTimeoutMs: -1 }, /connectTimeoutMs/],
    ['a text size over 2^31 - 1', { textSize: 2 ** 31 }, /textSize/],
    [
      'an unknown password encryption',
      { passwordEncryption: 'yes' as never },
      /passwordEncryption must be one of auto, require, disable, not yes/,
    ],
    [
      'an unknown row mode',
      { rowMode: 'map' as never },
      /rowMode must be one of object, array, not map/,
    ],
    ['a socket hook that is no function', { socket: 'tunnel' as never }, /socket must be/],
  ])('refuses %s', (_, options, message) => {
    expect(() => resolveConfig({ ...BASE, ...options })).toThrow(message);
  });
});
