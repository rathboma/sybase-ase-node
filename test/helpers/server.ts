// Integration-test server settings, from the environment with the docker
// defaults (docker/docker-compose.yml, docs/TESTING.md §3). Integration
// tests run only when ASE_HOST is set, so `npm test` never needs a server.

import { describe, type SuiteAPI } from 'vitest';

export interface ServerConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  /** Password of `sa`, for tests that need server-level rights. */
  saPassword: string;
}

/** Reads the config from `env`; unset or empty variables take the docker defaults. */
export function serverConfigFrom(env: NodeJS.ProcessEnv): ServerConfig {
  const value = (name: string, fallback: string): string => env[name] || fallback;
  const port = Number(value('ASE_PORT', '5000'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`ASE_PORT must be a TCP port number, got ${JSON.stringify(env.ASE_PORT)}`);
  }
  return {
    host: value('ASE_HOST', '127.0.0.1'),
    port,
    user: value('ASE_USER', 'ase_test'),
    password: value('ASE_PASSWORD', 'ase_test_pw1'),
    database: value('ASE_DATABASE', 'ase_node_test'),
    saPassword: value('ASE_SA_PASSWORD', 'sybase'),
  };
}

export const serverConfig: ServerConfig = serverConfigFrom(process.env);

/** True when ASE_HOST is set, i.e. a server is expected to be there. */
export const integrationEnabled: boolean = Boolean(process.env.ASE_HOST);

/** `describe` that skips (rather than fails) its tests when ASE_HOST is unset. */
export const describeIntegration: ReturnType<SuiteAPI['skipIf']> = describe.skipIf(
  !integrationEnabled,
);
