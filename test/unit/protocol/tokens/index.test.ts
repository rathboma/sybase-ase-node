import { describe, expect, it } from 'vitest';
import {
  TokenCode,
  type TokenLength,
  tokenLength,
  tokenName,
} from '../../../../src/protocol/tokens/index.ts';

type Expected = 'fixed1' | 'fixed2' | 'fixed4' | 'fixed8' | 'u8' | 'u16' | 'u32' | 'none';

function describeLength(length: TokenLength | undefined): Expected | undefined {
  if (length === undefined) return undefined;
  switch (length.kind) {
    case 'fixed':
      return `fixed${length.size}`;
    case 'prefix':
      return length.size === 1 ? 'u8' : length.size === 2 ? 'u16' : 'u32';
    case 'none':
      return 'none';
  }
}

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

// The length classes as 03 §1.2 lists them, written out as ranges rather
// than bit masks so the test doesn't restate the implementation.
const CLASSES: readonly (readonly [Expected, readonly number[]])[] = [
  ['none', range(0xc0, 0xdf)],
  ['fixed1', [0x30, 0x70, 0xb0, 0xf0].flatMap((base) => range(base, base + 3))],
  ['fixed2', [0x34, 0x74, 0xb4, 0xf4].flatMap((base) => range(base, base + 3))],
  ['fixed4', [0x38, 0x78, 0xb8, 0xf8].flatMap((base) => range(base, base + 3))],
  ['fixed8', [0x3c, 0x7c, 0xbc, 0xfc].flatMap((base) => range(base, base + 3))],
  ['u16', [...range(0x80, 0x8f), ...range(0xa0, 0xaf), ...range(0xe0, 0xef)]],
  ['u32', [0x10, ...range(0x20, 0x23), ...range(0x60, 0x63)]],
  ['u8', [...range(0x24, 0x2b), ...range(0x64, 0x6b)]],
];

// The "Length" column of the master token table (03 §1.3).
const MASTER_TABLE: Record<keyof typeof TokenCode, Expected> = {
  CURDECLARE3: 'u32',
  PARAMFMT2: 'u32',
  LANGUAGE: 'u32',
  ORDERBY2: 'u32',
  CURDECLARE2: 'u32',
  COLFMTOLD: 'u8',
  DEBUGCMD: 'u32',
  ROWFMT2: 'u32',
  DYNAMIC2: 'u32',
  OPTIONCMD2: 'u32',
  MSG: 'u8',
  LOGOUT: 'fixed1',
  OFFSET: 'fixed4',
  RETURNSTATUS: 'fixed4',
  PROCID: 'fixed8',
  CURCLOSE: 'u16',
  CURDELETE: 'u16',
  CURFETCH: 'u16',
  CURINFO: 'u16',
  CUROPEN: 'u16',
  CURUPDATE: 'u16',
  CURDECLARE: 'u16',
  CURINFO2: 'u16',
  CURINFO3: 'u16',
  COLNAME: 'u16',
  COLFMT: 'u16',
  EVENTNOTICE: 'u16',
  TABNAME: 'u16',
  COLINFO: 'u16',
  OPTIONCMD: 'u16',
  ALTNAME: 'u16',
  ALTFMT: 'u16',
  ORDERBY: 'u16',
  ERROR: 'u16',
  INFO: 'u16',
  RETURNVALUE: 'u16',
  LOGINACK: 'u16',
  CONTROL: 'u16',
  ALTCONTROL: 'u16',
  KEY: 'none',
  ROW: 'none',
  ALTROW: 'none',
  PARAMS: 'none',
  RPC: 'u16',
  CAPABILITY: 'u16',
  ENVCHANGE: 'u16',
  EED: 'u16',
  DBRPC: 'u16',
  DYNAMIC: 'u16',
  DBRPC2: 'u16',
  PARAMFMT: 'u16',
  ROWFMT: 'u16',
  DONE: 'fixed8',
  DONEPROC: 'fixed8',
  DONEINPROC: 'fixed8',
};

describe('tokenLength', () => {
  const expected = new Map<number, Expected>();
  for (const [kind, codes] of CLASSES) {
    for (const code of codes) {
      expect(expected.has(code), `0x${code.toString(16)} is in two classes`).toBe(false);
      expected.set(code, kind);
    }
  }

  it('classifies all 256 token bytes as 03 §1.2 lists them', () => {
    const actual = range(0, 255).map((code) => [code, describeLength(tokenLength(code))]);
    expect(actual).toEqual(range(0, 255).map((code) => [code, expected.get(code)]));
  });

  it('leaves the rest undefined: 0x00-0x0F, 0x11-0x1F, 0x2C-0x2F, 0x40-0x5F, 0x6C-0x6F, 0x90-0x9F', () => {
    const undefinedCodes = range(0, 255).filter((code) => tokenLength(code) === undefined);
    expect(undefinedCodes).toEqual([
      ...range(0x00, 0x0f),
      ...range(0x11, 0x1f),
      ...range(0x2c, 0x2f),
      ...range(0x40, 0x5f),
      ...range(0x6c, 0x6f),
      ...range(0x90, 0x9f),
    ]);
  });

  it.each(Object.entries(MASTER_TABLE))('%s has the length in the master table', (name, kind) => {
    const code = TokenCode[name as keyof typeof TokenCode];
    expect(describeLength(tokenLength(code))).toBe(kind);
  });

  it('is undefined outside a byte', () => {
    expect(tokenLength(256)).toBeUndefined();
    expect(tokenLength(-1)).toBeUndefined();
    expect(tokenLength(1.5)).toBeUndefined();
  });
});

describe('TokenCode', () => {
  it('has one name per code', () => {
    const codes = Object.values(TokenCode);
    expect(new Set(codes).size).toBe(codes.length);
  });
});

describe('tokenName', () => {
  it('names the tokens in the master table', () => {
    expect(tokenName(0xfd)).toBe('DONE');
    expect(tokenName(0x61)).toBe('ROWFMT2');
    expect(tokenName(0xd1)).toBe('ROW');
  });

  it('gives the code in hex for the rest', () => {
    expect(tokenName(0x3c)).toBe('TOKEN_0x3c');
    expect(tokenName(0x05)).toBe('TOKEN_0x05');
  });
});
