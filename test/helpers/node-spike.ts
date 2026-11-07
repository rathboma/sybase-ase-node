// The inputs behind the golden login in
// test/fixtures/captures/node-spike/login-select1.jsonl: the plaintext login
// the due-diligence spike (a dependency-free Node client, since retired)
// recorded byte for byte, which our encoders must reproduce (docs/protocol/01
// Appendix A).

import { resolveCharset } from '../../src/charset/index.ts';
import type { Capabilities } from '../../src/protocol/capabilities.ts';
import type { LoginRecordOptions } from '../../src/protocol/login/login-record.ts';

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** The capability bits the spike sent (01 §5.4): with SINT1 (82), without the later data-type bits. */
export const NODE_SPIKE_CAPABILITIES: Capabilities = {
  request: new Set([
    ...[1, 2, 4, 7, 8, 9, ...range(10, 32), 40, 49, 50, 51, 59, ...range(61, 64), 66, 71, 72],
    ...[79, 80, 82, 83, 86, 87, 93, 94],
  ]),
  response: new Set([33, 67]),
};

/** The login inputs behind `node-spike/login-select1.jsonl`. */
export const NODE_SPIKE_LOGIN: LoginRecordOptions = {
  user: 'sa',
  password: 'sybase',
  hostName: 'vm',
  hostProcess: '22522',
  appName: 'login-spike',
  serverName: 'DB_TEST',
  programName: 'node-spike',
  programVersion: [0, 1, 0, 0],
  language: 'us_english',
  charset: resolveCharset('iso_1'),
  packetSize: 2048,
};
