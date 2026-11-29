// Integration-test server settings, from the environment with the docker
// defaults (docker/docker-compose.yml, docs/TESTING.md §3). Integration
// tests run only when ASE_HOST is set, so `npm test` never needs a server.

import { fileURLToPath } from 'node:url';
import { describe, type SuiteAPI } from 'vitest';

/** The test CA the docker TLS server's certificate chains to (docker/tls/). */
const DOCKER_TLS_CA = fileURLToPath(new URL('../../docker/tls/ca.crt', import.meta.url));

export interface ServerConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  /** Password of `sa`, for tests that need server-level rights. */
  saPassword: string;
  /**
   * The SSL listener on `host` (`ASE_TLS_PORT`): unset, TLS tests skip.
   * The docker one is the ASE 15.7 server's, port 5443, where the same
   * `user` logs in (docker/docker-compose.yml).
   */
  tlsPort: number | undefined;
  /** Path of the CA certificate that validates `tlsPort` (`ASE_TLS_CA`). */
  tlsCa: string;
}

/** Reads the config from `env`; unset or empty variables take the docker defaults. */
export function serverConfigFrom(env: NodeJS.ProcessEnv): ServerConfig {
  const value = (name: string, fallback: string): string => env[name] || fallback;
  const tcpPort = (name: string, text: string): number => {
    const port = Number(text);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${name} must be a TCP port number, got ${JSON.stringify(env[name])}`);
    }
    return port;
  };
  const port = tcpPort('ASE_PORT', value('ASE_PORT', '5000'));
  const tlsPort = env.ASE_TLS_PORT ? tcpPort('ASE_TLS_PORT', env.ASE_TLS_PORT) : undefined;
  return {
    host: value('ASE_HOST', '127.0.0.1'),
    port,
    user: value('ASE_USER', 'ase_test'),
    password: value('ASE_PASSWORD', 'ase_test_pw1'),
    database: value('ASE_DATABASE', 'ase_node_test'),
    saPassword: value('ASE_SA_PASSWORD', 'sybase'),
    tlsPort,
    tlsCa: value('ASE_TLS_CA', DOCKER_TLS_CA),
  };
}

export const serverConfig: ServerConfig = serverConfigFrom(process.env);

/** True when ASE_HOST is set, i.e. a server is expected to be there. */
export const integrationEnabled: boolean = Boolean(process.env.ASE_HOST);

/** `describe` that skips (rather than fails) its tests when ASE_HOST is unset. */
export const describeIntegration: ReturnType<SuiteAPI['skipIf']> = describe.skipIf(
  !integrationEnabled,
);

/** `describeIntegration` that also skips when ASE_TLS_PORT is unset. */
export const describeTls: ReturnType<SuiteAPI['skipIf']> = describe.skipIf(
  !integrationEnabled || serverConfig.tlsPort === undefined,
);
