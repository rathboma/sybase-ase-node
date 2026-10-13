import { describe, expect, it } from 'vitest';
import { serverConfigFrom } from '../../helpers/server.ts';

describe('serverConfigFrom', () => {
  it('defaults to the docker test server', () => {
    expect(serverConfigFrom({})).toEqual({
      host: '127.0.0.1',
      port: 5000,
      user: 'ase_test',
      password: 'ase_test_pw1',
      database: 'ase_node_test',
      saPassword: 'sybase',
    });
  });

  it('takes every setting from the environment', () => {
    const config = serverConfigFrom({
      ASE_HOST: 'db.example',
      ASE_PORT: '5015',
      ASE_USER: 'u',
      ASE_PASSWORD: 'p',
      ASE_DATABASE: 'd',
      ASE_SA_PASSWORD: 'password',
      ASE_UNRELATED: 'x',
    });
    expect(config).toEqual({
      host: 'db.example',
      port: 5015,
      user: 'u',
      password: 'p',
      database: 'd',
      saPassword: 'password',
    });
  });

  it('treats empty variables as unset', () => {
    expect(serverConfigFrom({ ASE_HOST: '', ASE_PORT: '' })).toMatchObject({
      host: '127.0.0.1',
      port: 5000,
    });
  });

  it('rejects a port that is not a port number', () => {
    expect(() => serverConfigFrom({ ASE_PORT: 'abc' })).toThrow(/ASE_PORT/);
    expect(() => serverConfigFrom({ ASE_PORT: '70000' })).toThrow(/ASE_PORT/);
  });
});
