import { fileURLToPath } from 'node:url';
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
      tlsPort: undefined,
      tlsCa: fileURLToPath(new URL('../../../docker/tls/ca.crt', import.meta.url)),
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
      ASE_TLS_PORT: '5443',
      ASE_TLS_CA: '/certs/ca.pem',
      ASE_UNRELATED: 'x',
    });
    expect(config).toEqual({
      host: 'db.example',
      port: 5015,
      user: 'u',
      password: 'p',
      database: 'd',
      saPassword: 'password',
      tlsPort: 5443,
      tlsCa: '/certs/ca.pem',
    });
  });

  it('treats empty variables as unset', () => {
    expect(serverConfigFrom({ ASE_HOST: '', ASE_PORT: '', ASE_TLS_PORT: '' })).toMatchObject({
      host: '127.0.0.1',
      port: 5000,
      tlsPort: undefined,
    });
  });

  it('rejects a port that is not a port number', () => {
    expect(() => serverConfigFrom({ ASE_PORT: 'abc' })).toThrow(/ASE_PORT/);
    expect(() => serverConfigFrom({ ASE_PORT: '70000' })).toThrow(/ASE_PORT/);
    expect(() => serverConfigFrom({ ASE_TLS_PORT: '0' })).toThrow(/ASE_TLS_PORT/);
  });
});
