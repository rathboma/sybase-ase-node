// Capture replay: the server's login responses, as SAP's clients and jTDS
// received them, through the token decoders (docs/protocol/01 §6-7). Every
// response must parse to its end at every chunk boundary, with every
// decoder using up exactly the bytes its token declares.

import { createPublicKey } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ByteOrder } from '../../../../src/protocol/bytes/byte-reader.ts';
import type { Token } from '../../../../src/protocol/tokens/decoders.ts';
import { hasMore } from '../../../../src/protocol/tokens/done.ts';
import { LoginStatus, loginStatus } from '../../../../src/protocol/tokens/loginack.ts';
import {
  createParseContext,
  TokenStreamParser,
} from '../../../../src/protocol/tokens/token-stream-parser.ts';
import { DataType } from '../../../../src/types/datatypes.ts';
import { type Capture, listCaptures, loadCapture } from '../../../helpers/captures.ts';
import { parseTokens } from '../../../helpers/tokens.ts';

const parsed = new Map<string, Token[][]>();

/**
 * The server's messages from the first up to the one with the final
 * LOGINACK: one, or two when the server negotiated password encryption
 * first (01 §7.2). Each decoded with `parseTokens`, once per capture: the
 * 1-byte chunking of a key exchange takes a while.
 */
function loginResponses(capture: Capture): Token[][] {
  const cached = parsed.get(capture.file);
  if (cached !== undefined) return cached;
  const responses: Token[][] = [];
  for (const message of capture.messages.s2c) {
    const tokens = parseTokens(message.payload, capture.byteOrder);
    responses.push(tokens);
    const ack = tokens.find((t) => t.type === 'LOGINACK');
    if (ack !== undefined && loginStatus(ack) !== LoginStatus.NEGOTIATE) {
      parsed.set(capture.file, responses);
      return responses;
    }
  }
  throw new Error(`${capture.file}: no final LOGINACK`);
}

/**
 * The token names by the length rule alone, as tools/capture-dump.mjs
 * outlines a message: up to and including the first token without a length
 * (PARAMS), past which only a decoder can find the way.
 */
function outline(payload: Buffer, order: ByteOrder): string[] {
  const names: string[] = [];
  const parser = new TokenStreamParser({
    decoders: new Map(),
    context: createParseContext(order),
    onSkip: (token) => names.push(token.name),
  });
  parser.push(payload);
  try {
    while (parser.next() !== undefined);
    parser.endMessage();
  } catch (thrown) {
    const stop = /^(\w+) at byte \d+ has no length and no decoder/.exec((thrown as Error).message);
    if (stop?.[1] === undefined) throw thrown;
    names.push(stop[1]);
  }
  return names;
}

const LOGIN_CLIENTS = ['isql', 'jconnect', 'jtds', 'ase157', 'node-spike'];
const files = listCaptures().filter((file) => LOGIN_CLIENTS.some((c) => file.startsWith(`${c}/`)));

describe('login responses in the captures', () => {
  it('cover every client', () => {
    expect(new Set(files.map((file) => file.split('/')[0]))).toEqual(new Set(LOGIN_CLIENTS));
  });

  it.each(files)('%s: parses completely, at every chunk boundary', (file) => {
    const capture = loadCapture(file);
    const responses = loginResponses(capture);
    expect(responses.length).toBeLessThanOrEqual(2);
    responses.forEach((tokens, i) => {
      const payload = capture.messages.s2c[i]?.payload as Buffer;
      const names = outline(payload, capture.byteOrder);
      expect(tokens.map((t) => t.type).slice(0, names.length)).toEqual(names);
      // Every response ends with a final DONE (03 §5.6).
      const last = tokens.at(-1);
      expect(last?.type).toBe('DONE');
      expect(last?.type === 'DONE' && hasMore(last)).toBe(false);
    });
    const final = responses.at(-1) ?? [];
    expect(final.filter((t) => t.type === 'LOGINACK').map(loginStatus)).toEqual([
      LoginStatus.SUCCEED,
    ]);
    // The server's capabilities follow a successful LOGINACK (01 §5.1).
    const types = final.map((t) => t.type);
    expect(types.indexOf('CAPABILITY')).toBe(types.indexOf('LOGINACK') + 1);
  });

  it('carry the RSA public key of the key exchange intact', () => {
    // ASE 16 has a 2048-bit key; ASE 15.7 a 1024-bit one.
    const keys = files.flatMap((file) =>
      loginResponses(loadCapture(file))
        .flat()
        .flatMap((t) => (t.type === 'PARAMS' ? [{ file, values: t.values }] : [])),
    );
    expect(keys.map((k) => k.file).sort()).toEqual([
      'ase157/jconnect-encrypted-password.jsonl',
      'isql/alltypes.jsonl',
      'isql/browse.jsonl',
      'isql/compute.jsonl',
      'isql/ctlib-encrypted-login.jsonl',
      // CT-Lib asks for bit 106, so the server pushes its key into a
      // plaintext login too (01 §5.4).
      'isql/ctlib-plaintext-login.jsonl',
      'isql/dml.jsonl',
      'isql/encrypted-password.jsonl',
      'isql/error.jsonl',
      'isql/lob.jsonl',
      'isql/multi.jsonl',
      'isql/select1.jsonl',
      'isql/tx.jsonl',
      'jconnect/encrypted-password.jsonl',
      'node-spike/login-encrypt3.jsonl',
    ]);
    for (const { file, values } of keys) {
      const [suite, pem, nonce] = values;
      expect(suite).toBe(1);
      const key = createPublicKey((pem as Buffer).toString('latin1'));
      const bits = file.startsWith('ase157/') ? 1024 : 2048;
      expect(key.asymmetricKeyDetails?.modulusLength).toBe(bits);
      expect((nonce as Buffer).length).toBe(32);
    }
  });
});

// The exact sequences, field by field.

const SERVER = { server: 'DB_TEST', procedure: '', line: 0 };
const ENV_DATABASE = {
  type: 'ENVCHANGE',
  changes: [{ kind: 1, newValue: 'master', oldValue: 'master' }],
};
const ENV_CHARSET = {
  type: 'ENVCHANGE',
  changes: [{ kind: 3, newValue: 'iso_1', oldValue: 'iso_1' }],
};
const ENV_PACKET_SIZE = {
  type: 'ENVCHANGE',
  changes: [{ kind: 4, newValue: '2048', oldValue: '' }],
};
const EED = { type: 'EED', sqlState: 'ZZZZZ', status: 0, tranState: 1, severity: 10, ...SERVER };
const EED_DATABASE = {
  ...EED,
  number: 5701,
  state: 2,
  message: "Changed database context to 'master'.",
};
const LOGINACK = {
  type: 'LOGINACK',
  tdsVersion: '5.0.0.0',
  programName: 'ASE',
  programVersion: '16.0.3.2',
};
const KEY_EXCHANGE_FORMAT = {
  type: 'PARAMFMT',
  params: [
    { name: '', status: 0, userType: 0, dataType: DataType.INT4, locale: '' },
    { name: '', status: 0, userType: 0, dataType: DataType.LONGBINARY, length: 426, locale: '' },
    { name: '', status: 0, userType: 0, dataType: DataType.LONGBINARY, length: 32, locale: '' },
  ],
};
const KEY_EXCHANGE_PARAMS = { type: 'PARAMS', values: [1, expect.any(Buffer), expect.any(Buffer)] };

function capability(request: string, response: string): object {
  return {
    type: 'CAPABILITY',
    masks: [
      { kind: 1, mask: Buffer.from(request, 'hex') },
      { kind: 2, mask: Buffer.from(response, 'hex') },
    ],
  };
}

function done(status: number, count: number): object {
  return { type: 'DONE', status, tranState: 2, count };
}

const ISQL_CAPABILITY = capability('052ce0f9b587eabb617fffffffe6', '0000000000086000000200000000');

describe.each([
  [
    // CT-Lib requests capability 106 (command encryption), so the server
    // pushes its key into a plaintext login too, before the LOGINACK and
    // without a NEGOTIATE (01 §5.4).
    'isql/select1',
    [
      [
        { type: 'MSG', status: 1, id: 35 },
        KEY_EXCHANGE_FORMAT,
        KEY_EXCHANGE_PARAMS,
        done(1, 48),
        ENV_DATABASE,
        EED_DATABASE,
        ENV_PACKET_SIZE,
        { ...LOGINACK, status: 5 },
        ISQL_CAPABILITY,
        // The login DONE's count is the spid (01 §6.2).
        done(0, 48),
      ],
    ],
  ],
  [
    'isql/encrypted-password',
    [
      [
        { ...LOGINACK, status: 7 },
        { type: 'MSG', status: 1, id: 35 },
        KEY_EXCHANGE_FORMAT,
        KEY_EXCHANGE_PARAMS,
        done(0, 0),
      ],
      [
        ENV_DATABASE,
        EED_DATABASE,
        ENV_PACKET_SIZE,
        { ...LOGINACK, status: 5 },
        ISQL_CAPABILITY,
        done(0, 50),
      ],
    ],
  ],
  [
    // Big-endian; jConnect doesn't request capability 106, so it gets ENCRYPT3.
    'jconnect/encrypted-password',
    [
      [
        { ...LOGINACK, status: 7 },
        { type: 'MSG', status: 1, id: 30 },
        KEY_EXCHANGE_FORMAT,
        KEY_EXCHANGE_PARAMS,
        done(0, 0),
      ],
      [
        ENV_CHARSET,
        {
          ...EED,
          number: 5704,
          state: 1,
          message: "Changed client character set setting to 'iso_1'.",
        },
        ENV_DATABASE,
        EED_DATABASE,
        ENV_PACKET_SIZE,
        { ...LOGINACK, status: 5 },
        capability('01eff8ddf785eaeb617fffffffc6', '00084000000600000000'),
        done(0, 44),
      ],
    ],
  ],
  [
    // jTDS sets response capability 2 (NOEED), so its messages come as INFO,
    // class 0 (03 §6.2).
    'jtds/select1',
    [
      [
        ENV_CHARSET,
        {
          type: 'INFO',
          number: 5704,
          state: 1,
          severity: 0,
          message: "Changed client character set setting to 'iso_1'.",
          ...SERVER,
        },
        ENV_DATABASE,
        {
          type: 'INFO',
          number: 5701,
          state: 2,
          severity: 0,
          message: "Changed database context to 'master'.",
          ...SERVER,
        },
        { type: 'ENVCHANGE', changes: [{ kind: 2, newValue: 'us_english', oldValue: '' }] },
        {
          type: 'INFO',
          number: 5703,
          state: 1,
          severity: 0,
          message: "Changed language setting to 'us_english'.",
          ...SERVER,
        },
        ENV_PACKET_SIZE,
        { ...LOGINACK, status: 5 },
        capability('4ff785eaeb617fffffffc6', '0002000000060000000c'),
        done(0, 119),
      ],
    ],
  ],
] as const)('%s login response', (file, expected) => {
  it('decodes to the expected tokens', () => {
    expect(loginResponses(loadCapture(file))).toEqual(expected);
  });
});

describe('EED fields', () => {
  it('decodes 5701 "Changed database context to \'master\'."', () => {
    const [response] = loginResponses(loadCapture('jconnect/select1'));
    const eed = response?.find((t) => t.type === 'EED' && t.number === 5701);
    // As jConnect received it, big-endian: e5 0042 00001645 02 0a 05 "ZZZZZ" 00 0001 0026 ...
    expect(eed).toEqual({
      type: 'EED',
      number: 5701,
      state: 2,
      severity: 10,
      sqlState: 'ZZZZZ',
      status: 0,
      tranState: 1,
      message: "Changed database context to 'master'.",
      server: 'DB_TEST',
      procedure: '',
      line: 0,
    });
  });
});
