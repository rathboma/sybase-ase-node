import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { describe, expect, it } from 'vitest';
import { type ConnectOptions, resolveConfig } from '../../src/config.ts';
import { AseError } from '../../src/errors.ts';

const CA = readFileSync(new URL('../../docker/tls/ca.crt', import.meta.url));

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
      passwordEncryption: 'require',
      database: undefined,
      appName: 'sybase-ase-node',
      hostName: hostname(),
      hostProcess: String(process.pid),
      language: '',
      charset: 'utf8',
      codec: undefined,
      packetSize: 512,
      textSize: 2_147_483_647,
      quotedIdentifier: true,
      chained: false,
      ansiNull: false,
      isolationLevel: 1,
      init: undefined,
      rowMode: 'object',
      types: { bigint: 'bigint', decimal: 'string', dateTime: 'string', timeZone: 'utc' },
      connectTimeoutMs: 15_000,
      // No limit on a request by default: a GUI's report may run for minutes.
      requestTimeoutMs: 0,
      cancelTimeoutMs: 5000,
      keepAliveDelayMs: 30_000,
      padFixedLength: false,
      signal: undefined,
      socket: undefined,
      tls: undefined,
      byteOrder: 'le',
    });
    expect(resolveConfig({ ...BASE, socket }).socket).toBe(socket);
  });

  it("passes '' through as the host fields, which ASE stores as NULL", () => {
    const config = resolveConfig({ ...BASE, clientHostName: '', clientProcessId: '' });
    expect(config.hostName).toBe('');
    expect(config.hostProcess).toBe('');
  });

  it('takes what it is given', () => {
    const signal = new AbortController().signal;
    const codec = (): undefined => undefined;
    const config = resolveConfig({
      ...BASE,
      port: 4100,
      password: 'pw',
      passwordEncryption: 'disable',
      database: 'db1',
      appName: 'app',
      clientHostName: 'me',
      clientProcessId: 'tab 3',
      language: 'french',
      charset: 'CP850',
      codec,
      packetSize: 4096,
      connectTimeoutMs: 0,
      requestTimeoutMs: 30_000,
      cancelTimeoutMs: 0,
      keepAlive: { initialDelayMs: 5000 },
      textSize: 65536,
      session: {
        quotedIdentifier: false,
        chained: true,
        ansiNull: true,
        isolationLevel: 0,
        init: 'set rowcount 5',
      },
      rowMode: 'array',
      types: { decimal: 'number', dateTime: 'date', timeZone: 'local' },
      signal,
    });
    expect(config).toMatchObject({
      port: 4100,
      password: 'pw',
      passwordEncryption: 'disable',
      database: 'db1',
      appName: 'app',
      hostName: 'me',
      hostProcess: 'tab 3',
      language: 'french',
      // ASE's charset names are lowercase.
      charset: 'cp850',
      codec,
      packetSize: 4096,
      connectTimeoutMs: 0,
      requestTimeoutMs: 30_000,
      cancelTimeoutMs: 0,
      keepAliveDelayMs: 5000,
      textSize: 65536,
      quotedIdentifier: false,
      chained: true,
      ansiNull: true,
      isolationLevel: 0,
      init: 'set rowcount 5',
      rowMode: 'array',
      types: { bigint: 'bigint', decimal: 'number', dateTime: 'date', timeZone: 'local' },
      signal,
    });
  });

  it('takes undefined for any option with a default, as exactOptionalPropertyTypes allows', () => {
    const unset = undefined;
    const config = resolveConfig({
      ...BASE,
      port: unset,
      password: unset,
      passwordEncryption: unset,
      database: unset,
      appName: unset,
      clientHostName: unset,
      clientProcessId: unset,
      language: unset,
      charset: unset,
      codec: unset,
      packetSize: unset,
      connectTimeoutMs: unset,
      requestTimeoutMs: unset,
      cancelTimeoutMs: unset,
      keepAlive: unset,
      textSize: unset,
      session: {
        quotedIdentifier: unset,
        chained: unset,
        ansiNull: unset,
        isolationLevel: unset,
        init: unset,
      },
      rowMode: unset,
      types: { bigint: unset, decimal: unset, dateTime: unset, timeZone: unset },
      socket: unset,
      tls: unset,
      signal: unset,
      debug: unset,
    });
    expect(config).toEqual(resolveConfig(BASE));
    expect(resolveConfig({ ...BASE, session: unset, types: unset })).toEqual(resolveConfig(BASE));
  });

  it('keepAlive: on after 30 s idle by default, after a given delay, or off', () => {
    expect(resolveConfig({ ...BASE, keepAlive: true }).keepAliveDelayMs).toBe(30_000);
    expect(resolveConfig({ ...BASE, keepAlive: false }).keepAliveDelayMs).toBeUndefined();
    const delayed = resolveConfig({ ...BASE, keepAlive: { initialDelayMs: 1000 } });
    expect(delayed.keepAliveDelayMs).toBe(1000);
  });

  it('tls: none by default or with false; else the options and a secure context made from them', () => {
    expect(resolveConfig({ ...BASE, tls: false }).tls).toBeUndefined();
    const context = { secureContext: expect.objectContaining({ context: expect.anything() }) };
    expect(resolveConfig({ ...BASE, tls: true }).tls).toEqual(context);
    const tls = { ca: CA, servername: 'DB_TEST', minVersion: 'TLSv1' } as const;
    expect(resolveConfig({ ...BASE, tls }).tls).toEqual({ ...tls, ...context });
  });

  it('tls options OpenSSL cannot use: ETLS, before anything is sent', () => {
    const pem = readFileSync(new URL('../../docker/tls/DKSYBASE.crt', import.meta.url));
    const config = (): unknown =>
      resolveConfig({ ...BASE, tls: { cert: pem, key: pem, passphrase: 'wrong' } });
    expect(config).toThrow(AseError);
    expect(config).toThrow("the tls options can't be used: bad decrypt");
    // One that can't be right is Node's TypeError, as the other options' are.
    expect(() => resolveConfig({ ...BASE, tls: { minVersion: 'TLSv9' as never } })).toThrow(
      TypeError,
    );
  });

  it('takes null as the default for the string and boolean options, as undefined', () => {
    const config = resolveConfig({
      ...BASE,
      password: null as never,
      appName: null as never,
      language: null as never,
      session: { chained: null as never, init: null as never },
    });
    expect(config).toMatchObject({ password: '', appName: 'sybase-ase-node', chained: false });
    expect(resolveConfig({ ...BASE, session: null as never }).chained).toBe(false);
  });

  it('refuses options that are no object, as createPool does', () => {
    expect(() => resolveConfig(undefined as never)).toThrow(/^options must be an object$/);
    expect(() => resolveConfig(null as never)).toThrow(/^options must be an object$/);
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
    [
      'a request timeout no timer takes',
      { requestTimeoutMs: 2 ** 31 },
      /requestTimeoutMs must be an integer from 0 to 2147483647/,
    ],
    ['a fractional cancel timeout', { cancelTimeoutMs: 0.5 }, /cancelTimeoutMs must be an integer/],
    ['a keepAlive that is neither', { keepAlive: 30 as never }, /keepAlive must be a boolean or/],
    [
      // The system counts whole seconds, and takes less than one for "its own default".
      'a keepAlive delay under a second',
      { keepAlive: { initialDelayMs: 999 } },
      /keepAlive.initialDelayMs must be an integer from 1000 to 2147483647, not 999/,
    ],
    ['a signal that is none', { signal: {} as never }, /signal must be an AbortSignal/],
    [
      'a newPassword that is no string',
      { newPassword: 5 as never },
      /newPassword must be a string/,
    ],
    // ASE reads 0 as its 32 KB default (LIVE).
    ['a textSize of 0', { textSize: 0 }, /textSize must be an integer from 1 to 2147483647, not 0/],
    ['a password that is no string', { password: 123 as never }, /password must be a string/],
    ['an appName that is no string', { appName: 123 as never }, /appName must be a string/],
    ['a database that is no string', { database: 123 as never }, /database must be a string/],
    [
      'a clientProcessId that is no string',
      { clientProcessId: 7 as never },
      /clientProcessId must be a string/,
    ],
    [
      'a clientHostName that is no string',
      { clientHostName: {} as never },
      /clientHostName must be a string/,
    ],
    ['a language that is no string', { language: 1 as never }, /language must be a string/],
    ['a session that is no object', { session: 'x' as never }, /session must be an object/],
    [
      'a session.chained that is no boolean',
      { session: { chained: 'no' as never } },
      /session.chained must be a boolean/,
    ],
    [
      'a session.quotedIdentifier that is no boolean',
      { session: { quotedIdentifier: 1 as never } },
      /session.quotedIdentifier must be a boolean/,
    ],
    [
      'a session.ansiNull that is no boolean',
      { session: { ansiNull: 'on' as never } },
      /session.ansiNull must be a boolean/,
    ],
    [
      'a session.init that is no string',
      { session: { init: 5 as never } },
      /session.init must be a string/,
    ],
    ['a tls that is neither', { tls: 'yes' as never }, /tls must be a boolean or options/],
    ['a null tls', { tls: null as never }, /tls must be a boolean or options/],
    ['tls as an array', { tls: [] as never }, /tls must be a boolean or options/],
    ['tls.host', { tls: { host: 'other' } as never }, /tls.host can't be set/],
    ['tls.port', { tls: { port: 5443 } as never }, /tls.port can't be set/],
    ['tls.socket', { tls: { socket: {} } as never }, /tls.socket can't be set/],
    [
      'tls.secureContext',
      { tls: { secureContext: {} } as never },
      /tls.secureContext can't be set: the driver makes it/,
    ],
    ['a text size over 2^31 - 1', { textSize: 2 ** 31 }, /textSize/],
    [
      'an isolation level over 3',
      { session: { isolationLevel: 4 as never } },
      /session.isolationLevel must be an isolation level, 0 to 3, not 4/,
    ],
    [
      'an isolation level by name',
      { session: { isolationLevel: 'serializable' as never } },
      /session.isolationLevel must be an isolation level/,
    ],
    [
      'an unknown password encryption',
      { passwordEncryption: 'yes' as never },
      /passwordEncryption must be one of require, prefer, disable, not yes/,
    ],
    [
      'an unknown row mode',
      { rowMode: 'map' as never },
      /rowMode must be one of object, array, not map/,
    ],
    ['a socket hook that is no function', { socket: 'tunnel' as never }, /socket must be/],
    ['an empty charset', { charset: '' }, /charset must be a non-empty string/],
    ['a charset that is no string', { charset: 8 as never }, /charset must be a non-empty string/],
    ['a codec that is no function', { codec: {} as never }, /codec must be a function/],
    ['types that are no object', { types: 'string' as never }, /types must be an object/],
    ['a misspelt type option', { types: { datetime: 'date' } as never }, /no option datetime/],
    [
      'an unknown bigint mode',
      { types: { bigint: 'int' as never } },
      /types.bigint must be one of bigint, string, number, not int/,
    ],
    [
      'an unknown decimal mode',
      { types: { decimal: 'bigint' as never } },
      /types.decimal must be one of string, number, not bigint/,
    ],
    [
      'an unknown dateTime mode',
      { types: { dateTime: 'iso' as never } },
      /types.dateTime must be one of string, date, not iso/,
    ],
    [
      'an unknown timeZone mode',
      { types: { timeZone: 'Europe/Paris' as never } },
      /types.timeZone must be one of utc, local, not Europe\/Paris/,
    ],
  ])('refuses %s', (_, options, message) => {
    expect(() => resolveConfig({ ...BASE, ...options })).toThrow(message);
  });
});
