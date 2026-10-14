import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CAPTURES_DIR,
  listCaptures,
  loadCapture,
  PACKET_ATTN,
  PACKET_LOGIN,
} from '../../helpers/captures.ts';

describe('listCaptures', () => {
  // readdirSync gives `isql\select1.jsonl` on Windows; callers match on `/`.
  it('lists the captures as <client>/<scenario>.jsonl on every OS', () => {
    const files = listCaptures();
    expect(files).toContain('isql/select1.jsonl');
    expect(files.filter((file) => !/^[\w-]+\/[\w-]+\.jsonl$/.test(file))).toEqual([]);
  });
});

describe('loadCapture', () => {
  it('reassembles messages from packets', () => {
    const capture = loadCapture('isql/select1');
    expect(capture.conn).toBe(1);
    expect(capture.byteOrder).toBe('le');
    expect(capture.packets).toHaveLength(9);

    const [login, language] = capture.messages.c2s;
    expect(login?.type).toBe(PACKET_LOGIN);
    expect(login?.packets.map((p) => p.length)).toEqual([512, 107]);
    expect(login?.payload).toHaveLength(504 + 99);
    // The language request is a TDS_LANGUAGE token (0x21).
    expect(language?.payload[0]).toBe(0x21);

    const [loginResponse] = capture.messages.s2c;
    expect(loginResponse?.packets.map((p) => p.seq)).toEqual([0, 1, 2]);
    expect(loginResponse?.payload).toEqual(
      Buffer.concat(loginResponse?.packets.map((p) => p.bytes.subarray(8)) ?? []),
    );
  });

  it('delimits messages by EOM even when the packet type changes', () => {
    // The password-negotiation response starts as type 0x04 and continues
    // as 0x0F (docs/protocol/01 §2.1).
    const [negotiation] = loadCapture('isql/encrypted-password').messages.s2c;
    expect(negotiation?.packets.map((p) => p.type)).toEqual([0x04, 0x0f]);
    expect(negotiation?.type).toBe(0x04);
    expect(negotiation?.payload).toHaveLength(504 + 34);
  });

  it('makes an attention packet a message of its own', () => {
    const { c2s } = loadCapture('jtds/cancel').messages;
    const attention = c2s.find((m) => m.type === PACKET_ATTN);
    expect(attention?.packets).toHaveLength(1);
    expect(attention?.payload).toHaveLength(0);
    expect(attention?.eom).toBe(true);
  });

  it('reads the byte order from the login record', () => {
    expect(loadCapture('jconnect/select1').byteOrder).toBe('be');
    expect(loadCapture('jtds/select1.jsonl').byteOrder).toBe('le');
    expect(loadCapture(join(CAPTURES_DIR, 'ase157', 'jconnect-select-utf8.jsonl')).byteOrder).toBe(
      'be',
    );
  });

  describe('with hand-made files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'captures-test-'));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    // A login record whose only meaningful byte is lint2 (payload byte 124).
    const login = Buffer.alloc(8 + 200);
    login.writeUInt8(PACKET_LOGIN, 0);
    login.writeUInt8(0x01, 1);
    login.writeUInt16BE(login.length, 2);
    login.writeUInt8(3, 8 + 124);

    function packet(type: number, status: number, payload: number[]): Buffer {
      const header = Buffer.from([type, status, 0, 0, 0, 0, 0, 0]);
      header.writeUInt16BE(8 + payload.length, 2);
      return Buffer.concat([header, Buffer.from(payload)]);
    }

    function write(name: string, records: object[]): string {
      const file = join(dir, name);
      writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n'));
      return file;
    }

    const record = (conn: number, dir: string, seq: number, bytes: Buffer): object => ({
      conn,
      dir,
      seq,
      t: 0,
      type: bytes[0],
      status: bytes[1],
      len: bytes.length,
      hex: bytes.toString('hex'),
    });

    it('needs a connection number when a file holds several', () => {
      const file = write('two.jsonl', [
        record(1, 'c2s', 0, login),
        record(2, 'c2s', 0, login),
        record(2, 's2c', 0, packet(0x04, 0x01, [0xfd])),
      ]);
      expect(() => loadCapture(file)).toThrow(/holds connections 1, 2/);
      expect(loadCapture(file, 2).messages.s2c).toHaveLength(1);
      expect(loadCapture(file, 1).messages.s2c).toHaveLength(0);
      expect(() => loadCapture(file, 3)).toThrow(/no connection 3/);
    });

    it('flags a message cut off by the end of the capture', () => {
      const file = write('cut.jsonl', [
        record(1, 'c2s', 0, login),
        record(1, 's2c', 0, packet(0x04, 0x00, [1, 2])),
      ]);
      const [cut] = loadCapture(file).messages.s2c;
      expect(cut?.eom).toBe(false);
      expect(cut?.payload).toEqual(Buffer.from([1, 2]));
    });

    it('rejects raw chunks and captures without a login', () => {
      const raw = write('raw.jsonl', [{ conn: 1, dir: 'c2s', seq: 0, t: 0, raw: true, hex: '16' }]);
      expect(() => loadCapture(raw)).toThrow(/raw/);
      const noLogin = write('nologin.jsonl', [record(1, 'c2s', 0, packet(0x0f, 0x01, [0x71]))]);
      expect(() => loadCapture(noLogin)).toThrow(/no login record/);
    });
  });
});
