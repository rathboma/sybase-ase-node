import { describe, expect, it } from 'vitest';
import { connect, createPool, parseConnectionUrl } from '../../src/index.ts';

describe('parseConnectionUrl', () => {
  it('reads user, password, host, port and database', () => {
    expect(parseConnectionUrl('sybase://sa:secret@db.example.com:5000/pubs2')).toEqual({
      host: 'db.example.com',
      port: 5000,
      user: 'sa',
      password: 'secret',
      database: 'pubs2',
    });
  });

  it('leaves out what the URL leaves out', () => {
    expect(parseConnectionUrl('sybase://ase_test@localhost')).toEqual({
      host: 'localhost',
      user: 'ase_test',
    });
    expect(parseConnectionUrl('sybase://ase_test@localhost/')).toEqual({
      host: 'localhost',
      user: 'ase_test',
    });
  });

  it('percent-decodes the user, password and database', () => {
    expect(parseConnectionUrl('sybase://m%40x:p%3A%2F%40%25w%23@h/my%2Fdb')).toEqual({
      host: 'h',
      user: 'm@x',
      password: 'p:/@%w#',
      database: 'my/db',
    });
    expect(parseConnectionUrl('sybase://u:%C3%A9t%C3%A9@h').password).toBe('été');
  });

  it('keeps the host case and unwraps an IPv6 address', () => {
    expect(parseConnectionUrl('sybase://u@DB-Host:4100').host).toBe('DB-Host');
    expect(parseConnectionUrl('sybase://u@[::1]:5000')).toMatchObject({ host: '::1', port: 5000 });
  });

  it('reads the query parameters', () => {
    expect(
      parseConnectionUrl(
        'sybase://u@h?charset=utf8&appName=My%20App&clientHostName=web1&clientProcessId=tab%203' +
          '&language=french&passwordEncryption=require&rowMode=array&packetSize=4096' +
          '&textSize=65536&connectTimeoutMs=5000&requestTimeoutMs=0&cancelTimeoutMs=1000' +
          '&tls=true&keepAlive=false',
      ),
    ).toEqual({
      host: 'h',
      user: 'u',
      charset: 'utf8',
      appName: 'My App',
      clientHostName: 'web1',
      clientProcessId: 'tab 3',
      language: 'french',
      passwordEncryption: 'require',
      rowMode: 'array',
      packetSize: 4096,
      textSize: 65536,
      connectTimeoutMs: 5000,
      requestTimeoutMs: 0,
      cancelTimeoutMs: 1000,
      tls: true,
      keepAlive: false,
    });
  });

  it.each([
    ['no scheme', 'localhost:5000', /must begin with sybase:\/\/, not localhost:/],
    ['not a URL', 'sybase://u@h:x', /not a valid URL/],
    ['another scheme', 'postgres://u@h/db', /must begin with sybase:\/\/, not postgres:/],
    ['no host', 'sybase://u@/db', /not a valid URL|no host/],
    ['no user', 'sybase://h:5000/db', /no user/],
    ['a fragment', 'sybase://u@h/db#x', /no #fragment/],
    ['a path past the database', 'sybase://u@h/db/x', /path is the database/],
    ['an unknown parameter', 'sybase://u@h?charst=utf8', /can't set charst/],
    ['a parameter a URL cannot carry', 'sybase://u@h?session=x', /can't set session/],
    ['an inherited name', 'sybase://u@h?toString=x', /can't set toString/],
    ['a parameter twice', 'sybase://u@h?charset=a&charset=b', /sets charset twice/],
    ['a number that is no number', 'sybase://u@h?packetSize=4k', /whole number, not 4k/],
    ['a negative number', 'sybase://u@h?connectTimeoutMs=-1', /whole number, not -1/],
    ['a boolean that is no boolean', 'sybase://u@h?tls=1', /true or false, not 1/],
    ['bad percent-encoding', 'sybase://u:%E0%A4@h', /password .*not valid percent-encoding/],
    ['a port out of range', 'sybase://u@h:70000', /not a valid URL/],
  ])('refuses %s', (_what, url, message) => {
    expect(() => parseConnectionUrl(url)).toThrow(TypeError);
    expect(() => parseConnectionUrl(url)).toThrow(message);
  });

  it('does not put the URL, which may hold a password, in its errors', () => {
    expect(() => parseConnectionUrl('sybase://u:hunter2@h:99999')).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('hunter2') }),
    );
  });

  it('refuses a non-string', () => {
    expect(() => parseConnectionUrl(5 as never)).toThrow(/must be a string/);
  });
});

describe('a URL in place of options', () => {
  it('is checked by connect() as options would be', async () => {
    await expect(connect('sybase://u@h?packetSize=1')).rejects.toThrow(/packetSize/);
    await expect(connect('mysql://u@h')).rejects.toThrow(TypeError);
  });

  it('is checked by createPool() as options would be', () => {
    expect(() => createPool('sybase://u@h?rowMode=table')).toThrow(/rowMode/);
    expect(() => createPool('sybase://u@h?max=5')).toThrow(/can't set max/);
  });

  it('makes a pool', async () => {
    const pool = createPool('sybase://u:pw@127.0.0.1:1/db');
    await pool.end();
  });
});
