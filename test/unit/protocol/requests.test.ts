// The request encoders against what SAP's clients and jTDS sent: every
// LANGUAGE request, with parameters or without, and every logout in the
// captures, byte for byte, in both byte orders (docs/protocol/03 §2.1-2.2,
// 01 §9).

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
import { TokenCode } from '../../../src/protocol/tokens/index.ts';
import type { ParamFormat } from '../../../src/protocol/tokens/paramfmt.ts';
import { createParseContext } from '../../../src/protocol/tokens/token-stream-parser.ts';
import { DataType } from '../../../src/types/datatypes.ts';
import { readValue } from '../../../src/types/values.ts';
import { listCaptures, loadCapture } from '../../helpers/captures.ts';
import { splitParamRequest } from '../../helpers/params.ts';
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
    expect(clients).toEqual(new Set(['isql', 'jconnect', 'jtds', 'ase157', 'node-spike']));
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
