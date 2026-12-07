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

  it('takes an unencoded @ or : in the password, and an empty password as none', () => {
    expect(parseConnectionUrl('sybase://u:p@ss:w@h').password).toBe('p@ss:w');
    expect(parseConnectionUrl('sybase://u:@h')).toEqual({ host: 'h', user: 'u' });
  });

  it('reads + in the query as a space and %2B as a plus, but + in the password as a plus', () => {
    expect(parseConnectionUrl('sybase://u:a+b@h?appName=a+b&clientProcessId=build%2B42')).toEqual({
      host: 'h',
      user: 'u',
      password: 'a+b',
      appName: 'a b',
      clientProcessId: 'build+42',
    });
  });

  it('reads an empty query value as the default, and 1/0 as true/false', () => {
    expect(parseConnectionUrl('sybase://u@h?appName=&tls=&keepAlive=0&charset=')).toEqual({
      host: 'h',
      user: 'u',
      keepAlive: false,
    });
    expect(parseConnectionUrl('sybase://u@h?tls=1').tls).toBe(true);
  });

  it('takes a URL object', () => {
    expect(parseConnectionUrl(new URL('sybase://u@h:4100/db'))).toEqual({
      host: 'h',
      port: 4100,
      user: 'u',
      database: 'db',
    });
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
    ['a boolean that is no boolean', 'sybase://u@h?tls=yes', /true or false, not yes/],
    ['bad percent-encoding', 'sybase://u:%E0%A4@h', /password .*not valid percent-encoding/],
    ['a tab in the password', 'sybase://u:sec\tret@h', /tab, a newline/],
    ['a newline in the database', 'sybase://u@h/a\nb', /tab, a newline/],
    ['surrounding space', ' sybase://u@h', /surrounding space/],
    ['a percent-encoded host', 'sybase://u@h%41', /host may not be percent-encoded/],
    ['a non-ASCII host', 'sybase://u@bücher', /host may not be percent-encoded/],
    ['dot segments', 'sybase://u@h/a/../b', /path is the database/],
    ['a database named ..', 'sybase://u@h/..', /database \. or \.\./],
    ['a database named %2e', 'sybase://u@h/%2e', /database \. or \.\./],
    ['newPassword', 'sybase://u@h?newPassword=x', /can't set newPassword/],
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

  it('takes a URL object in connect() and createPool()', async () => {
    await expect(connect(new URL('sybase://u@h?packetSize=1'))).rejects.toThrow(/packetSize/);
    await createPool(new URL('sybase://u@127.0.0.1:1')).end();
  });

  it('makes a pool', async () => {
    const pool = createPool('sybase://u:pw@127.0.0.1:1/db');
    await pool.end();
  });
});
