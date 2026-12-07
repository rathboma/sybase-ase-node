// The login record and message (docs/protocol/01 §4, §5): byte for byte
// against the spike's golden login (node-spike/login-select1), and field by
// field against what CT-Lib, jTDS and jConnect sent in the captures.

import { describe, expect, it } from 'vitest';
import { builtInCharset, type Charset, codecCharset } from '../../../../src/charset/index.ts';
import type { ByteOrder } from '../../../../src/protocol/bytes/byte-reader.ts';
import {
  CANONICAL_CAPABILITIES,
  encodeCapabilityToken,
} from '../../../../src/protocol/capabilities.ts';
import {
  DEFAULT_APP_NAME,
  DEFAULT_PROGRAM_NAME,
  ENCRYPTED_PASSWORD_SECLOGIN,
  encodeLoginMessage,
  encodeLoginRecord,
  LOGIN_RECORD_LENGTH,
  type LoginRecordOptions,
  MAX_PASSWORD_LENGTH,
  passwordBytes,
} from '../../../../src/protocol/login/login-record.ts';
import { PacketType } from '../../../../src/protocol/packet.ts';
import { PacketWriter } from '../../../../src/protocol/packet-writer.ts';
import { version } from '../../../../src/version.ts';
import { listCaptures, loadCapture } from '../../../helpers/captures.ts';
import { NODE_SPIKE_CAPABILITIES, NODE_SPIKE_LOGIN } from '../../../helpers/node-spike.ts';

type FieldKind = 'string' | 'bytes';

/** The login record's fields (01 §4.1): offset, size, and whether a length byte follows. */
const FIELDS: readonly (readonly [name: string, offset: number, size: number, kind: FieldKind])[] =
  [
    ['lhostname', 0, 30, 'string'],
    ['lusername', 31, 30, 'string'],
    ['lpw', 62, 30, 'string'],
    ['lhostproc', 93, 30, 'string'],
    ['lint2', 124, 1, 'bytes'],
    ['lint4', 125, 1, 'bytes'],
    ['lchar', 126, 1, 'bytes'],
    ['lflt', 127, 1, 'bytes'],
    ['ldate', 128, 1, 'bytes'],
    ['lusedb', 129, 1, 'bytes'],
    ['ldmpld', 130, 1, 'bytes'],
    ['linterfacespare', 131, 1, 'bytes'],
    ['ltype', 132, 1, 'bytes'],
    ['lbufsize', 133, 4, 'bytes'],
    ['lspare', 137, 3, 'bytes'],
    ['lappname', 140, 30, 'string'],
    ['lservname', 171, 30, 'string'],
    ['lrempw', 202, 255, 'string'],
    ['ltds', 458, 4, 'bytes'],
    ['lprogname', 462, 10, 'string'],
    ['lprogvers', 473, 4, 'bytes'],
    ['lnoshort', 477, 1, 'bytes'],
    ['lflt4', 478, 1, 'bytes'],
    ['ldate4', 479, 1, 'bytes'],
    ['llanguage', 480, 30, 'string'],
    ['lsetlang', 511, 1, 'bytes'],
    ['loldsecure', 512, 2, 'bytes'],
    ['lseclogin', 514, 1, 'bytes'],
    ['lsecbulk', 515, 1, 'bytes'],
    ['lhalogin', 516, 1, 'bytes'],
    ['lhasessionid', 517, 6, 'bytes'],
    ['lsecspare', 523, 2, 'bytes'],
    ['lcharset', 525, 30, 'string'],
    ['lsetcharset', 556, 1, 'bytes'],
    ['lpacketsize', 557, 6, 'string'],
    ['ldummy', 564, 4, 'bytes'],
  ];

/** Each field's bytes as hex: a string field's whole array, then its length byte. */
function fields(record: Buffer): Record<string, string> {
  return Object.fromEntries(
    FIELDS.map(([name, offset, size, kind]) => [
      name,
      record.subarray(offset, offset + size + (kind === 'string' ? 1 : 0)).toString('hex'),
    ]),
  );
}

/** A string field's value: its used length of bytes. */
function text(record: Buffer, name: string): string {
  const [, offset, size] = FIELDS.find(([n]) => n === name) ?? [];
  if (offset === undefined || size === undefined) throw new Error(`no field ${name}`);
  return record.toString('latin1', offset, offset + (record[offset + size] ?? 0));
}

/** The fields of `ours` that differ from `theirs`. */
function differences(ours: Buffer, theirs: Buffer): string[] {
  const a = fields(ours);
  const b = fields(theirs);
  return Object.keys(a).filter((name) => a[name] !== b[name]);
}

/** A charset by name: a built-in one, or Latin-1 under another name. */
function charsetNamed(name: string): Charset {
  return (
    builtInCharset(name) ??
    codecCharset(name, {
      encode: (text) => Buffer.from(text, 'latin1'),
      decode: (bytes) => Buffer.from(bytes).toString('latin1'),
    })
  );
}

/** Our record for the same user, names, versions and options as a captured one. */
function recordLike(theirs: Buffer, byteOrder: ByteOrder): Buffer {
  const encrypted = theirs[514] !== 0;
  return encodeLoginRecord({
    user: text(theirs, 'lusername'),
    password: text(theirs, 'lpw'),
    encryptPassword: encrypted,
    hostName: text(theirs, 'lhostname'),
    hostProcess: text(theirs, 'lhostproc'),
    appName: text(theirs, 'lappname'),
    serverName: text(theirs, 'lservname'),
    programName: text(theirs, 'lprogname'),
    programVersion: [...theirs.subarray(473, 477)] as [number, number, number, number],
    language: text(theirs, 'llanguage'),
    charset: charsetNamed(text(theirs, 'lcharset')),
    packetSize: Number(text(theirs, 'lpacketsize')),
    byteOrder,
  });
}

describe('encodeLoginMessage against the golden capture', () => {
  it('reproduces the spike login in node-spike/login-select1 byte for byte', () => {
    const golden = loadCapture('node-spike/login-select1').messages.c2s[0]?.packets ?? [];
    expect(golden.map((p) => p.bytes.length)).toEqual([512, 107]);
    const message = encodeLoginMessage(NODE_SPIKE_LOGIN, NODE_SPIKE_CAPABILITIES);
    const packets = new PacketWriter().encode(PacketType.LOGIN, message);
    expect(packets.map((p) => p.toString('hex'))).toEqual(
      golden.map((p) => p.bytes.toString('hex')),
    );
  });
});

describe('encodeLoginRecord against SAP clients and jTDS, field by field', () => {
  // Each client's fields that differ from ours, given the same inputs, and why:
  //
  // - lsetlang, lsetcharset: CT-Lib and jConnect leave some of the
  //   notification flags off. We want every LANG/CHARSET change as an
  //   ENVCHANGE to track session state (01 §4.1 note 1).
  // - lhalogin: CT-Lib and jConnect say they can follow a login redirect
  //   (0x08). We can't, so a clustered server would answer a redirect we'd
  //   report as a failed login (01 §4.5).
  // - llanguage: CT-Lib sends length 0 with stale bytes behind it
  //   ("\0s_english"); we zero the unused part of every field.
  // - ldmpld: jConnect sends 0, CT-Lib 1, with no observable difference;
  //   we follow CT-Lib (01 §4.1 note 2).
  // - lbufsize: jConnect sends 512; the spec says it's never specified,
  //   and everyone else sends 0.
  const expected: Record<string, string[]> = {
    isql: ['llanguage', 'lsetlang', 'lhalogin', 'lsetcharset'],
    jconnect: ['ldmpld', 'lbufsize', 'lsetlang', 'lhalogin'],
    ase157: ['ldmpld', 'lbufsize', 'lsetlang', 'lhalogin'],
    jtds: [],
    'node-spike': [],
    // Our own logins (M6.2's cancel captures).
    driver: [],
  };

  it.each(listCaptures())('%s', (file) => {
    const capture = loadCapture(file);
    const theirs = capture.messages.c2s[0]?.payload.subarray(0, LOGIN_RECORD_LENGTH);
    expect(theirs?.length).toBe(LOGIN_RECORD_LENGTH);
    const client = file.split('/')[0] ?? '';
    const ours = recordLike(theirs as Buffer, capture.byteOrder);
    expect(differences(ours, theirs as Buffer)).toEqual(expected[client]);
  });
});

describe('encodeLoginRecord', () => {
  const minimal: LoginRecordOptions = { user: 'sa', password: 'sybase' };

  it('is 568 bytes', () => {
    expect(encodeLoginRecord(minimal).length).toBe(LOGIN_RECORD_LENGTH);
  });

  it('defaults to a little-endian utf8 session asking for 512-byte packets (01 §11)', () => {
    const record = encodeLoginRecord(minimal);
    const f = fields(record);
    expect([f.lint2, f.lint4, f.lchar, f.lflt, f.ldate, f.lflt4, f.ldate4]).toEqual([
      '03',
      '01',
      '06',
      '0a',
      '09',
      '0d',
      '11',
    ]);
    expect(text(record, 'lcharset')).toBe('utf8');
    expect(text(record, 'lpacketsize')).toBe('512');
    expect(text(record, 'llanguage')).toBe('');
    expect(text(record, 'lappname')).toBe(DEFAULT_APP_NAME);
    expect(text(record, 'lprogname')).toBe(DEFAULT_PROGRAM_NAME);
    expect(text(record, 'lhostname')).toBe('');
    expect(f.lprogvers).toBe(Buffer.from([...version.split('.').map(Number), 0]).toString('hex'));
    expect(f.ltds).toBe('05000000');
    expect([f.lusedb, f.lsetlang, f.lsetcharset]).toEqual(['01', '01', '01']);
    expect([f.ldmpld, f.ltype, f.lnoshort, f.lseclogin, f.lsecbulk, f.lhalogin]).toEqual([
      '01',
      '00',
      '00',
      '00',
      '00',
      '00',
    ]);
    expect(f.loldsecure).toBe('0000');
  });

  it('writes a big-endian session as jConnect does (01 §4.2)', () => {
    const f = fields(encodeLoginRecord({ ...minimal, byteOrder: 'be' }));
    expect([f.lint2, f.lint4, f.lchar, f.lflt, f.ldate, f.lflt4, f.ldate4]).toEqual([
      '02',
      '00',
      '06',
      '04',
      '08',
      '0c',
      '10',
    ]);
  });

  it('sends a plaintext password in lpw and as the universal remote password (01 §4.3)', () => {
    const record = encodeLoginRecord(minimal);
    expect(text(record, 'lpw')).toBe('sybase');
    expect(record.subarray(202, 210).toString('hex')).toBe(
      `0006${Buffer.from('sybase').toString('hex')}`,
    );
    expect(record[457]).toBe(8);
    expect(record[514]).toBe(0);
  });

  it('leaves the password out when it will be encrypted (01 §7.2)', () => {
    const record = encodeLoginRecord({ user: 'sa', password: 'secret!', encryptPassword: true });
    expect(record[514]).toBe(ENCRYPTED_PASSWORD_SECLOGIN);
    expect(ENCRYPTED_PASSWORD_SECLOGIN).toBe(0xa1);
    expect(record[92]).toBe(0);
    expect(record.subarray(202, 458).every((b) => b === 0)).toBe(true);
    expect(record.includes(Buffer.from('secret!'))).toBe(false);
  });

  it('sends no remote password for an empty password', () => {
    const record = encodeLoginRecord({ user: 'guest' });
    expect(record.subarray(62, 93).every((b) => b === 0)).toBe(true);
    expect(record.subarray(202, 458).every((b) => b === 0)).toBe(true);
  });

  it('sends the first 30 bytes of a longer password, all ASE keeps (01 §7.1)', () => {
    const password = 'Abcdefghij1234567890Abcdefghij1234567890ZZ';
    const record = encodeLoginRecord({ ...minimal, password });
    expect(MAX_PASSWORD_LENGTH).toBe(30);
    expect(text(record, 'lpw')).toBe(password.slice(0, 30));
    expect(record[457]).toBe(32);
    expect(record.toString('latin1', 204, 234)).toBe(password.slice(0, 30));
    expect(passwordBytes(password).toString('latin1')).toBe(password.slice(0, 30));
  });

  it('writes the user name in the client charset, as the password (01 §6.3)', () => {
    const utf8 = encodeLoginRecord({ ...minimal, user: 'josé日' });
    const bytes = Buffer.from('josé日', 'utf8');
    expect(utf8[61]).toBe(bytes.length);
    expect(utf8.subarray(31, 31 + bytes.length)).toEqual(bytes);
    const iso1 = encodeLoginRecord({ ...minimal, user: 'josé', charset: charsetNamed('iso_1') });
    expect(iso1[61]).toBe(4);
    expect(iso1.subarray(31, 35)).toEqual(Buffer.from('josé', 'latin1'));
  });

  it('writes the password and the app name in the client charset (01 §6.3, §7.1)', () => {
    const record = encodeLoginRecord({ ...minimal, password: 'pässwörd€', appName: 'Café' });
    const utf8 = Buffer.from('pässwörd€', 'utf8');
    expect(record[92]).toBe(utf8.length);
    expect(record.subarray(62, 62 + utf8.length)).toEqual(utf8);
    // é is two bytes in UTF-8, so `?` (01 §6.3); in iso_1 it is itself.
    expect(text(record, 'lappname')).toBe('Caf?');
    const eRoman8 = codecCharset('roman8', {
      encode: (s) => Buffer.from(s.replace('é', '\xc5'), 'latin1'),
      decode: (b) => Buffer.from(b).toString('latin1').replace('\xc5', 'é'),
    });
    const appRecord = encodeLoginRecord({ ...minimal, appName: 'Café', charset: eRoman8 });
    expect(appRecord.subarray(140, 144)).toEqual(Buffer.from('Caf\xc5', 'latin1'));

    const iso1 = encodeLoginRecord({
      ...minimal,
      password: 'pässwörd',
      charset: charsetNamed('iso_1'),
    });
    expect(iso1.subarray(62, 70)).toEqual(Buffer.from('pässwörd', 'latin1'));
    expect(text(iso1, 'lcharset')).toBe('iso_1');
    // Any codec: roman8 has ä at 0xCC and ö at 0xCE.
    const roman8 = codecCharset('roman8', {
      encode: (s) => Buffer.from(s.replace('ä', '\xcc').replace('ö', '\xce'), 'latin1'),
      decode: (b) => Buffer.from(b).toString('latin1').replace('\xcc', 'ä').replace('\xce', 'ö'),
    });
    const record8 = encodeLoginRecord({ ...minimal, password: 'pässwörd', charset: roman8 });
    expect(record8.subarray(62, 70)).toEqual(Buffer.from('p\xccssw\xcerd', 'latin1'));
    expect(text(record8, 'lcharset')).toBe('roman8');
  });

  it('cuts a password to its first 30 bytes, in the client charset', () => {
    const password = `${'a'.repeat(28)}äö`;
    expect(passwordBytes(password)).toEqual(Buffer.from(password, 'utf8').subarray(0, 30));
    expect(passwordBytes(password, charsetNamed('iso_1'))).toEqual(Buffer.from(password, 'latin1'));
  });

  it.each([
    ['user', { user: 'u'.repeat(31) }, /user name is 31 bytes in utf8/],
    // 29 characters, 31 bytes in UTF-8.
    ['user', { user: `${'u'.repeat(28)}日` }, /user name is 31 bytes in utf8/],
    ['language', { language: 'l'.repeat(31) }, /language is 31 bytes/],
    ['charset', { charset: charsetNamed('c'.repeat(31)) }, /charset is 31 bytes/],
    [
      'user',
      { user: 'Łukasz', charset: charsetNamed('iso_1') },
      /user name has characters outside iso_1/,
    ],
    [
      'password',
      { password: 'pass€', charset: charsetNamed('iso_1') },
      /password has characters outside iso_1/,
    ],
    [
      'password',
      { password: 'pass€', charset: charsetNamed('cp850') },
      /password has characters outside cp850/,
    ],
  ] as const)('refuses a %s that would change the login', (_, options, message) => {
    expect(() => encodeLoginRecord({ ...minimal, ...options })).toThrow(message);
    expect(() => encodeLoginRecord({ ...minimal, ...options })).toThrow(RangeError);
  });

  it('accepts a 30-byte user name', () => {
    expect(text(encodeLoginRecord({ user: 'u'.repeat(30) }), 'lusername')).toBe('u'.repeat(30));
  });

  it('cuts descriptive names to fit, in the client charset, ? for what it can’t hold in a byte', () => {
    const record = encodeLoginRecord({
      ...minimal,
      hostName: 'h'.repeat(40),
      hostProcess: '1'.repeat(40),
      appName: `Beekeeper Studio™ ${'x'.repeat(30)}`,
      serverName: 's'.repeat(40),
      programName: 'sybase-ase-node',
    });
    expect(text(record, 'lhostname')).toBe('h'.repeat(30));
    expect(text(record, 'lhostproc')).toBe('1'.repeat(30));
    // ™ is 3 bytes in UTF-8: `?`, as ASE would keep the 3 bytes' length.
    expect(text(record, 'lappname')).toBe(`Beekeeper Studio? ${'x'.repeat(12)}`);
    // One iso_1 can't hold is `?`; what it can, in it.
    const iso1 = encodeLoginRecord({
      ...minimal,
      appName: 'Studio™ é',
      charset: charsetNamed('iso_1'),
    });
    expect(text(iso1, 'lappname')).toBe('Studio? é');
    expect(text(record, 'lservname')).toBe('s'.repeat(30));
    expect(text(record, 'lprogname')).toBe('sybase-ase');
  });

  it.each([512, 2048, 65535])('asks for packet size %i', (packetSize) => {
    expect(text(encodeLoginRecord({ ...minimal, packetSize }), 'lpacketsize')).toBe(
      String(packetSize),
    );
  });

  it.each([0, 511, 65536, 1024.5, Number.NaN])('refuses packet size %s', (packetSize) => {
    expect(() => encodeLoginRecord({ ...minimal, packetSize })).toThrow(RangeError);
  });

  it.each([[[1, 2, 3]], [[1, 2, 3, 256]], [[1, 2, 3, -1]], [[1, 2, 3, 0.5]]])(
    'refuses program version %j',
    (programVersion) => {
      const options = { ...minimal, programVersion } as unknown as LoginRecordOptions;
      expect(() => encodeLoginRecord(options)).toThrow(RangeError);
    },
  );
});

describe('encodeLoginMessage', () => {
  it('is the record and the canonical CAPABILITY token, in two 512-byte packets', () => {
    const message = encodeLoginMessage({ user: 'sa', password: 'sybase' });
    expect(message.subarray(0, LOGIN_RECORD_LENGTH)).toEqual(
      encodeLoginRecord({ user: 'sa', password: 'sybase' }),
    );
    expect(message.subarray(LOGIN_RECORD_LENGTH)).toEqual(
      encodeCapabilityToken(CANONICAL_CAPABILITIES),
    );
    const packets = new PacketWriter().encode(PacketType.LOGIN, message);
    expect(packets.map((p) => [p[0], p[1], p.length])).toEqual([
      [0x02, 0x00, 512],
      [0x02, 0x01, 8 + 603 - 504],
    ]);
  });

  it('writes the token length in the session byte order', () => {
    const message = encodeLoginMessage({ user: 'sa', byteOrder: 'be' });
    expect(message.subarray(LOGIN_RECORD_LENGTH, LOGIN_RECORD_LENGTH + 3).toString('hex')).toBe(
      'e20020',
    );
  });
});
