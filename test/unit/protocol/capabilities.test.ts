// The capability masks (docs/protocol/01 §5, 02 §6, PLAN D14): the
// canonical set, the bit numbering, the token we send, and what the
// server's echo in the captures says.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CANONICAL_CAPABILITIES,
  capabilitiesFromToken,
  decodeCapabilityMask,
  encodeCapabilityMask,
  encodeCapabilityToken,
  FORBIDDEN_REQUEST_CAPABILITIES,
  FORBIDDEN_RESPONSE_CAPABILITIES,
  RequestCapability,
  ResponseCapability,
} from '../../../src/protocol/capabilities.ts';
import { LOGIN_RECORD_LENGTH } from '../../../src/protocol/login/login-record.ts';
import { CapabilityKind, type CapabilityToken } from '../../../src/protocol/tokens/capability.ts';
import { type Capture, listCaptures, loadCapture } from '../../helpers/captures.ts';
import { NODE_SPIKE_CAPABILITIES } from '../../helpers/node-spike.ts';
import { parseMessage } from '../../helpers/tokens.ts';

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

const sorted = (bits: Iterable<number>): number[] => [...bits].sort((a, b) => a - b);

const token = (request: string, response: string): CapabilityToken => ({
  type: 'CAPABILITY',
  masks: [
    { kind: CapabilityKind.REQUEST, mask: Buffer.from(request, 'hex') },
    { kind: CapabilityKind.RESPONSE, mask: Buffer.from(response, 'hex') },
  ],
});

describe('the canonical capability set (01 §5.4)', () => {
  it('has the documented masks', () => {
    expect(encodeCapabilityMask(CANONICAL_CAPABILITIES.request).toString('hex')).toBe(
      '010860f98185ea9e6101ffffff96',
    );
    expect(encodeCapabilityMask(CANONICAL_CAPABILITIES.response).toString('hex')).toBe(
      '0000000000080000000200000000',
    );
  });

  it('is the documented bits', () => {
    expect(sorted(CANONICAL_CAPABILITIES.request)).toEqual([
      ...[1, 2, 4, 7, 8, 9, ...range(10, 32), 40, 45, 46, 49, 50, 51, 52, 55, 57, 59],
      ...[...range(61, 64), 66, 71, 72, 79, 80, 83, 84, 85, 86, 87, 93, 94, 99, 104],
    ]);
    expect(sorted(CANONICAL_CAPABILITIES.response)).toEqual([33, 67]);
  });

  it('never requests SINT1, OOB attentions, urgent events, cluster features or ODCE', () => {
    expect(FORBIDDEN_REQUEST_CAPABILITIES).toEqual([39, 44, 81, 82, 89, 96, 97, 106]);
    for (const bit of FORBIDDEN_REQUEST_CAPABILITIES) {
      expect(CANONICAL_CAPABILITIES.request.has(bit), `request bit ${bit}`).toBe(false);
    }
  });

  it('never sets NOEED', () => {
    expect(FORBIDDEN_RESPONSE_CAPABILITIES).toEqual([2]);
    expect(CANONICAL_CAPABILITIES.response.has(ResponseCapability.RES_NOEED)).toBe(false);
  });

  it('asks for the modern types and ROWFMT2 (02 §6)', () => {
    const R = RequestCapability;
    for (const bit of [R.WIDETABLE, R.DATA_INT8, R.DATA_UINT8, R.DATA_DATE, R.DATA_TIME]) {
      expect(CANONICAL_CAPABILITIES.request.has(bit)).toBe(true);
    }
    for (const bit of [R.DATA_BIGDATETIME, R.DATA_USECS, R.DATA_UNITEXT, R.DATA_NLBIN]) {
      expect(CANONICAL_CAPABILITIES.request.has(bit)).toBe(true);
    }
    expect(CANONICAL_CAPABILITIES.response.has(ResponseCapability.RES_NOXNLDATA)).toBe(false);
  });

  it('is what ASE 16.0 and 15.7 granted, less MSTMT and BITN (01 §5.4)', () => {
    // The echo recorded with tools/tdsprobe on 2026-10-12, and with bits 99
    // (REQ_LANG_BATCH) and 104 (DYNAMIC_SUPPRESS_PARAMFMT) by the driver on
    // both servers on 2026-12-04.
    const echo = capabilitiesFromToken(
      token('010860f98185ea9a6101ffffff86', '0000000000080000000200000000'),
    );
    const R = RequestCapability;
    expect(sorted(echo.request)).toEqual(
      sorted(CANONICAL_CAPABILITIES.request).filter(
        (bit) => bit !== R.REQ_MSTMT && bit !== R.DATA_BITN,
      ),
    );
    expect(echo.response).toEqual(CANONICAL_CAPABILITIES.response);
  });
});

describe('the named bits', () => {
  it.each([
    ['request', RequestCapability, 106],
    ['response', ResponseCapability, 68],
  ] as const)('%s: unique numbers up to %i', (_, names, highest) => {
    const bits = Object.values(names);
    expect(new Set(bits).size).toBe(bits.length);
    expect(Math.max(...bits)).toBe(highest);
    expect(Math.min(...bits)).toBe(1);
  });

  it('follow the spec table for the classic types', () => {
    expect(RequestCapability.DATA_INT1).toBe(10);
    expect(RequestCapability.DATA_LCHAR).toBe(28);
    expect(RequestCapability.DATA_MONEYN).toBe(32);
    expect(ResponseCapability.DATA_NOINT1).toBe(4);
    expect(ResponseCapability.DATA_NOLCHAR).toBe(22);
    expect(ResponseCapability.DATA_NOMONEYN).toBe(26);
  });
});

describe('capability masks (01 §5.1)', () => {
  it('number the bits from the end: the worked example', () => {
    const lang = encodeCapabilityMask([RequestCapability.REQ_LANG]);
    expect(lang.toString('hex')).toBe(`${'00'.repeat(13)}02`);
    const odce = encodeCapabilityMask([RequestCapability.REQ_COMMAND_ENCRYPTION]);
    expect(odce.toString('hex')).toBe(`04${'00'.repeat(13)}`);
  });

  it('round-trip any set of bits', () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.integer({ min: 1, max: 111 })), (bits) => {
        expect(decodeCapabilityMask(encodeCapabilityMask(bits))).toEqual(sorted(bits));
      }),
    );
  });

  it('take a length', () => {
    expect(encodeCapabilityMask([1, 79], 10).toString('hex')).toBe('80000000000000000002');
    expect(decodeCapabilityMask(Buffer.from('80000000000000000002', 'hex'))).toEqual([1, 79]);
  });

  it.each([0, -1, 112, 1.5, Number.NaN])('refuse bit %s', (bit) => {
    expect(() => encodeCapabilityMask([bit])).toThrow(RangeError);
  });
});

describe('encodeCapabilityToken', () => {
  it("reproduces the spike's token in the golden capture", () => {
    // node-spike/login-select1.jsonl: the login's second packet, from offset 0x48.
    expect(encodeCapabilityToken(NODE_SPIKE_CAPABILITIES).toString('hex')).toBe(
      'e22000010e000060cd8185e80e0101ffffff96020e0000000000080000000200000000',
    );
  });

  it('writes the length in the session byte order', () => {
    const be = encodeCapabilityToken(CANONICAL_CAPABILITIES, 'be');
    const le = encodeCapabilityToken(CANONICAL_CAPABILITIES, 'le');
    expect(be.subarray(0, 3).toString('hex')).toBe('e20020');
    expect(le.subarray(0, 3).toString('hex')).toBe('e22000');
    expect(be.subarray(3)).toEqual(le.subarray(3));
    expect(le.length).toBe(35);
  });

  it('parses back to the same sets', () => {
    const [parsed] = parseMessage([encodeCapabilityToken(CANONICAL_CAPABILITIES)], 'le');
    expect(parsed?.type).toBe('CAPABILITY');
    expect(capabilitiesFromToken(parsed as CapabilityToken)).toEqual(CANONICAL_CAPABILITIES);
  });
});

describe('capabilitiesFromToken', () => {
  it('merges a kind sent twice and ignores other kinds', () => {
    const caps = capabilitiesFromToken({
      type: 'CAPABILITY',
      masks: [
        { kind: CapabilityKind.REQUEST, mask: Buffer.from('0002', 'hex') },
        { kind: CapabilityKind.SECURITY, mask: Buffer.from('ffff', 'hex') },
        { kind: CapabilityKind.REQUEST, mask: Buffer.from('0100', 'hex') },
      ],
    });
    expect(sorted(caps.request)).toEqual([1, 8]);
    expect(caps.response.size).toBe(0);
  });

  // In every capture the server only cleared bits: what it granted is a
  // subset of what the client asked for, in both kinds (01 §5.1).
  it.each(listCaptures())('%s: the server grants a subset of the request', (file) => {
    const capture = loadCapture(file);
    const sent = capabilitiesFromToken(clientCapabilities(capture));
    const granted = capabilitiesFromToken(serverCapabilities(capture));
    expect(granted.request.size).toBeGreaterThan(0);
    for (const kind of ['request', 'response'] as const) {
      expect(sorted(granted[kind]).filter((bit) => !sent[kind].has(bit))).toEqual([]);
    }
  });
});

/** The CAPABILITY token after the login record. */
function clientCapabilities(capture: Capture): CapabilityToken {
  const login = capture.messages.c2s[0]?.payload ?? Buffer.alloc(0);
  const [found] = parseMessage([login.subarray(LOGIN_RECORD_LENGTH)], capture.byteOrder);
  if (found?.type !== 'CAPABILITY') throw new Error(`${capture.file}: no client CAPABILITY`);
  return found;
}

/** The server's echo, in the last login response (after any password negotiation). */
function serverCapabilities(capture: Capture): CapabilityToken {
  for (const message of capture.messages.s2c) {
    const found = parseMessage([message.payload], capture.byteOrder).find(
      (t) => t.type === 'CAPABILITY',
    );
    if (found?.type === 'CAPABILITY') return found;
  }
  throw new Error(`${capture.file}: no server CAPABILITY`);
}
