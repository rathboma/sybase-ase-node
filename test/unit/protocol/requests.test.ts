// The request encoders against what SAP's clients and jTDS sent: every
// LANGUAGE request, with parameters or without, every procedure call and
// every logout in the captures, byte for byte, in both byte orders
// (docs/protocol/03 §2.1-2.2, §3.1-3.2, 01 §9).

import { describe, expect, it } from 'vitest';
import { ByteReader } from '../../../src/protocol/bytes/byte-reader.ts';
import { PacketType } from '../../../src/protocol/packet.ts';
import { PacketWriter } from '../../../src/protocol/packet-writer.ts';
import {
  encodeLanguage,
  encodeLanguageWithParams,
  LanguageStatus,
} from '../../../src/protocol/requests/language.ts';
import { encodeLogout } from '../../../src/protocol/requests/logout.ts';
import { encodeOptionList } from '../../../src/protocol/requests/optioncmd.ts';
import {
  DBRPC2_MAX_NAME,
  encodeDbRpc,
  encodeRpc,
  RpcOptions,
} from '../../../src/protocol/requests/rpc.ts';
import { TokenCode } from '../../../src/protocol/tokens/index.ts';
import type { ParamFormat } from '../../../src/protocol/tokens/paramfmt.ts';
import { createParseContext } from '../../../src/protocol/tokens/token-stream-parser.ts';
import { DataType } from '../../../src/types/datatypes.ts';
import { readValue } from '../../../src/types/values.ts';
import { listCaptures, loadCapture } from '../../helpers/captures.ts';
import { splitParamRequest, splitRpcRequest, valueSlices } from '../../helpers/params.ts';
import { parseTokens } from '../../helpers/tokens.ts';

const captures = listCaptures().map((file) => loadCapture(file));

/** Client messages that are one LANGUAGE token and nothing else. */
const languageRequests = captures.flatMap((capture) =>
  capture.messages.c2s
    .filter((m) => m.payload[0] === TokenCode.LANGUAGE)
    .filter((m) => {
      const length =
        capture.byteOrder === 'le' ? m.payload.readUInt32LE(1) : m.payload.readUInt32BE(1);
      return 5 + length === m.payload.length;
    })
    .map((m) => ({ file: capture.file, order: capture.byteOrder, payload: m.payload })),
);

describe('encodeLanguage', () => {
  it('has requests from every client to compare with', () => {
    const clients = new Set(languageRequests.map((r) => r.file.split(/[\\/]/).at(-2)));
    expect(clients).toEqual(
      new Set(['isql', 'jconnect', 'jtds', 'ase157', 'node-spike', 'driver']),
    );
  });

  it('matches every LANGUAGE request in the captures', () => {
    for (const { file, order, payload } of languageRequests) {
      const status = payload[5] ?? -1;
      const text = payload.subarray(6);
      expect(encodeLanguage(text, order, status), file).toEqual(payload);
    }
  });

  it('sets the status byte: 0 for plain text, 0x01 when parameters follow', () => {
    const text = Buffer.from('select 1');
    expect(encodeLanguage(text)).toEqual(Buffer.concat([Buffer.from([0x21, 9, 0, 0, 0, 0]), text]));
    expect(encodeLanguage(text, 'be', LanguageStatus.PARAMS)).toEqual(
      Buffer.concat([Buffer.from([0x21, 0, 0, 0, 9, 1]), text]),
    );
  });
});

/** Client messages that are a LANGUAGE token with parameters after it. */
const paramRequests = captures.flatMap((capture) =>
  capture.messages.c2s
    .filter((m) => m.payload[0] === TokenCode.LANGUAGE && m.payload[5] === LanguageStatus.PARAMS)
    .map((m) => ({ file: capture.file, order: capture.byteOrder, payload: m.payload })),
);

describe('encodeLanguageWithParams', () => {
  it('rebuilds every LANGUAGE request with parameters in the captures from its formats and values', () => {
    // jConnect, jTDS, and CT-Lib (isql's `use @p0`).
    const clients = new Set(paramRequests.map((r) => r.file.split(/[\\/]/).at(-2)));
    expect(clients).toEqual(new Set(['jconnect', 'jtds', 'isql', 'ase157']));
    for (const { file, order, payload } of paramRequests) {
      const parts = splitParamRequest(payload, order);
      const reader = new ByteReader(order);
      reader.push(parts.valuesBytes.subarray(1));
      const params = parts.formats.map((format) => {
        const before = reader.available();
        readValue(reader, format, createParseContext(order));
        const start = parts.valuesBytes.length - before;
        const data = parts.valuesBytes.subarray(start, start + before - reader.available());
        return { format, data };
      });
      const rebuilt = encodeLanguageWithParams(parts.text, params, {
        byteOrder: order,
        encodeText: (text) => Buffer.from(text, 'latin1'),
        allowWide: true,
      });
      if (parts.formatType === 'PARAMFMT') {
        expect(rebuilt.toString('hex'), file).toBe(payload.toString('hex'));
        continue;
      }
      // CT-Lib sends PARAMFMT2 where PARAMFMT would do, which the driver sends.
      const ours = splitParamRequest(rebuilt, order);
      expect(ours.formatType, file).toBe('PARAMFMT');
      expect(ours.languageBytes, file).toEqual(parts.languageBytes);
      expect(ours.formats, file).toEqual(parts.formats);
      expect(ours.valuesBytes, file).toEqual(parts.valuesBytes);
    }
  });

  it('LANGUAGE with status 0x01, then PARAMFMT and PARAMS, which read back at every split', () => {
    const format: ParamFormat = {
      name: '@p1',
      status: 0,
      userType: 0,
      dataType: DataType.INTN,
      length: 4,
      locale: '',
    };
    for (const order of ['le', 'be'] as const) {
      const data = order === 'le' ? Buffer.of(4, 42, 0, 0, 0) : Buffer.of(4, 0, 0, 0, 42);
      const message = encodeLanguageWithParams(Buffer.from('select @p1'), [{ format, data }], {
        byteOrder: order,
        encodeText: (text) => Buffer.from(text),
        allowWide: false,
      });
      expect(message.subarray(0, 16)).toEqual(
        encodeLanguage(Buffer.from('select @p1'), order, LanguageStatus.PARAMS),
      );
      const tokens = parseTokens(message.subarray(16), order);
      expect(tokens).toEqual([
        { type: 'PARAMFMT', params: [format] },
        { type: 'PARAMS', values: [42] },
      ]);
    }
  });

  it('PARAMFMT2 only when PARAMFMT cannot hold the format and wide formats are allowed', () => {
    const params = Array.from({ length: 5000 }, (_, i) => ({
      format: {
        name: `@p${i + 1}`,
        status: 0,
        userType: 0,
        dataType: DataType.INTN,
        length: 4,
        locale: '',
      } satisfies ParamFormat,
      data: Buffer.of(4, 1, 0, 0, 0),
    }));
    const options = { byteOrder: 'le', encodeText: (t: string) => Buffer.from(t) } as const;
    const wide = encodeLanguageWithParams(Buffer.from('x'), params, {
      ...options,
      allowWide: true,
    });
    expect(wide[7]).toBe(TokenCode.PARAMFMT2);
    expect(splitParamRequest(wide, 'le').values).toHaveLength(5000);
    expect(() =>
      encodeLanguageWithParams(Buffer.from('x'), params, { ...options, allowWide: false }),
    ).toThrow(expect.objectContaining({ code: 'EPARAM' }));
  });
});

/** Client messages that are a procedure call. */
const rpcRequests = captures.flatMap((capture) =>
  capture.messages.c2s
    .filter((m) => m.payload[0] === TokenCode.DBRPC || m.payload[0] === TokenCode.DBRPC2)
    .map((m) => ({ file: capture.file, order: capture.byteOrder, payload: m.payload })),
);

describe('encodeRpc', () => {
  const latin1 = (text: string) => Buffer.from(text, 'latin1');
  const intParam = (name: string, status = 0): ParamFormat => ({
    name,
    status,
    userType: 0,
    dataType: DataType.INTN,
    length: 4,
    locale: '',
  });

  it("rebuilds every procedure call in the captures, jConnect's (big-endian) and jTDS's", () => {
    // jConnect calls sp_mda after every login; the proc scenario has an output parameter.
    const clients = new Set(rpcRequests.map((r) => r.file.split(/[\\/]/).at(-2)));
    expect(clients).toEqual(new Set(['jconnect', 'jtds', 'ase157']));
    expect(new Set(rpcRequests.map((r) => r.order))).toEqual(new Set(['le', 'be']));
    for (const { file, order, payload } of rpcRequests) {
      const parts = splitRpcRequest(payload, order);
      expect(parts.wide, file).toBe(false);
      const slices = valueSlices(parts, order);
      const params = parts.formats.map((format, i) => ({ format, data: slices[i] as Buffer }));
      const rebuilt = encodeRpc(parts.name, params, {
        byteOrder: order,
        encodeText: latin1,
        allowWide: true,
        allowDbRpc2: true,
        recompile: (parts.options & RpcOptions.RECOMPILE) !== 0,
      });
      expect(rebuilt.toString('hex'), file).toBe(payload.toString('hex'));
    }
  });

  it("jConnect's and jTDS's capture_p call: positional, the output flagged RETURN", () => {
    for (const client of ['jconnect', 'jtds']) {
      const capture = loadCapture(`${client}/proc`);
      const call = capture.messages.c2s.find(
        (m) => m.payload[0] === TokenCode.DBRPC && m.payload.includes('capture_p'),
      );
      const parts = splitRpcRequest(call?.payload as Buffer, capture.byteOrder);
      expect(parts.name.toString()).toBe('capture_p');
      expect(parts.options).toBe(RpcOptions.PARAMS);
      expect(parts.formats.map((f) => [f.name, f.status & 0x01, f.dataType])).toEqual([
        ['', 0, DataType.INTN],
        ['', 1, DataType.VARCHAR],
      ]);
      expect(parts.values).toEqual([5, null]);
    }
  });

  it.each(['le', 'be'] as const)(
    'DBRPC: name, options, then PARAMFMT and PARAMS, which read back at every split (%s)',
    (order) => {
      const data = order === 'le' ? Buffer.of(4, 42, 0, 0, 0) : Buffer.of(4, 0, 0, 0, 42);
      const format = intParam('@a', 0x01);
      const message = encodeRpc(Buffer.from('p'), [{ format, data }], {
        byteOrder: order,
        encodeText: latin1,
        allowWide: false,
        allowDbRpc2: true,
      });
      const header = order === 'le' ? [0xe6, 4, 0, 1, 0x70, 2, 0] : [0xe6, 0, 4, 1, 0x70, 0, 2];
      expect([...message.subarray(0, 7)]).toEqual(header);
      expect(parseTokens(message.subarray(7), order)).toEqual([
        { type: 'PARAMFMT', params: [format] },
        { type: 'PARAMS', values: [42] },
      ]);
    },
  );

  it('without parameters: DBRPC alone, no PARAMS option; recompile sets its option', () => {
    const options = {
      byteOrder: 'le',
      encodeText: latin1,
      allowWide: true,
      allowDbRpc2: true,
    } as const;
    expect([...encodeRpc(latin1('sp_who'), [], options)]).toEqual([
      0xe6,
      9,
      0,
      6,
      ...latin1('sp_who'),
      0,
      0,
    ]);
    const recompiled = encodeRpc(latin1('sp_who'), [], { ...options, recompile: true });
    expect(splitRpcRequest(recompiled, 'le').options).toBe(RpcOptions.RECOMPILE);
    const both = encodeRpc(
      latin1('p'),
      [{ format: intParam(''), data: Buffer.of(4, 1, 0, 0, 0) }],
      { ...options, recompile: true },
    );
    expect(splitRpcRequest(both, 'le').options).toBe(RpcOptions.RECOMPILE | RpcOptions.PARAMS);
  });

  it('DBRPC2 for a name over 255 bytes, if the server granted it; DBRPC up to 255', () => {
    const options = { byteOrder: 'be', encodeText: latin1, allowWide: true } as const;
    const name255 = latin1('p'.repeat(255));
    const narrow = encodeRpc(name255, [], { ...options, allowDbRpc2: true });
    expect(splitRpcRequest(narrow, 'be')).toMatchObject({ wide: false, name: name255 });
    const name266 = latin1(`tempdb.dbo.${'p'.repeat(255)}`);
    const wide = encodeRpc(name266, [{ format: intParam(''), data: Buffer.of(4, 0, 0, 0, 1) }], {
      ...options,
      allowDbRpc2: true,
    });
    // e8, u16 length 4 + 266, u16 name length, name, u16 options.
    expect([...wide.subarray(0, 5)]).toEqual([0xe8, 0x01, 0x0e, 0x01, 0x0a]);
    expect(splitRpcRequest(wide, 'be')).toMatchObject({
      wide: true,
      name: name266,
      options: RpcOptions.PARAMS,
      values: [1],
    });
    expect(() => encodeRpc(name266, [], { ...options, allowDbRpc2: false })).toThrow(
      expect.objectContaining({
        code: 'EPARAM',
        message: expect.stringMatching(/266 bytes: over 255 needs DBRPC2.*capability 87/),
      }),
    );
  });

  it("refuses a name too long for the token's length", () => {
    expect(encodeDbRpc(Buffer.alloc(DBRPC2_MAX_NAME, 0x70), 'le', 0, true)).toHaveLength(
      DBRPC2_MAX_NAME + 7,
    );
    expect(() => encodeDbRpc(Buffer.alloc(DBRPC2_MAX_NAME + 1), 'le', 0, true)).toThrow(
      expect.objectContaining({ code: 'EPARAM' }),
    );
    expect(() => encodeDbRpc(Buffer.alloc(256))).toThrow(
      expect.objectContaining({ code: 'EPARAM' }),
    );
  });

  it('PARAMFMT2 when PARAMFMT cannot hold the format and wide formats are allowed', () => {
    const params = Array.from({ length: 5000 }, (_, i) => ({
      format: intParam(`@p${i + 1}`),
      data: Buffer.of(4, 1, 0, 0, 0),
    }));
    const options = { byteOrder: 'le', encodeText: latin1, allowDbRpc2: true } as const;
    const wide = encodeRpc(latin1('p'), params, { ...options, allowWide: true });
    expect(splitRpcRequest(wide, 'le')).toMatchObject({ formatType: 'PARAMFMT2' });
    expect(splitRpcRequest(wide, 'le').values).toHaveLength(5000);
    expect(() => encodeRpc(latin1('p'), params, { ...options, allowWide: false })).toThrow(
      expect.objectContaining({ code: 'EPARAM' }),
    );
  });
});

describe('encodeLogout', () => {
  it('matches every logout in the captures', () => {
    const logouts = captures.flatMap((c) =>
      c.messages.c2s.filter((m) => m.payload[0] === TokenCode.LOGOUT),
    );
    expect(logouts.length).toBeGreaterThan(0);
    for (const logout of logouts) {
      expect(logout.type).toBe(PacketType.NORMAL);
      expect(encodeLogout()).toEqual(logout.payload);
    }
  });

  it('is the golden capture packet once framed', () => {
    const last = loadCapture('node-spike/login-select1').messages.c2s.at(-1)?.packets;
    expect(new PacketWriter(2048).encode(PacketType.NORMAL, encodeLogout())).toEqual(
      last?.map((p) => p.bytes),
    );
  });
});

describe('encodeOptionList', () => {
  it('is OPTIONCMD LIST for the option, with no argument (03 §7.2)', () => {
    // What ASE 16.0 and 15.7 answered with the option's INFO (LIVE).
    expect(encodeOptionList(3).toString('hex')).toBe('a60300030300');
    expect(encodeOptionList(3, 'be').toString('hex')).toBe('a60003030300');
    expect(encodeOptionList(21, 'le').toString('hex')).toBe('a60300031500');
  });
});
