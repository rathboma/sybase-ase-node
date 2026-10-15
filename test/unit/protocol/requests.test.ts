// The request encoders against what SAP's clients and jTDS sent: every
// plain LANGUAGE request and every logout in the captures, byte for byte,
// in both byte orders (docs/protocol/03 §2.1, 01 §9).

import { describe, expect, it } from 'vitest';
import { PacketType } from '../../../src/protocol/packet.ts';
import { PacketWriter } from '../../../src/protocol/packet-writer.ts';
import { encodeLanguage, LanguageStatus } from '../../../src/protocol/requests/language.ts';
import { encodeLogout } from '../../../src/protocol/requests/logout.ts';
import { TokenCode } from '../../../src/protocol/tokens/index.ts';
import { listCaptures, loadCapture } from '../../helpers/captures.ts';
import { loadSpikeCapture } from '../../helpers/spike.ts';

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
    expect(clients).toEqual(new Set(['isql', 'jconnect', 'jtds', 'ase157']));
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
    const last = loadSpikeCapture('login-select1')
      .filter((p) => p.dir === 'c2s')
      .at(-1);
    expect(new PacketWriter(2048).encode(PacketType.NORMAL, encodeLogout())).toEqual([last?.bytes]);
  });
});
