// The password-encryption exchange (docs/protocol/01 §7.2): the server's
// key offer from the captures, RSA-OAEP checked against a key we hold, and
// the reply re-encoded byte for byte against CT-Lib's and jConnect's.

import { constants, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AseError } from '../../../../src/errors.ts';
import {
  CIPHER_SUITE_RSA,
  encodePasswordReply,
  encryptWithNonce,
  type KeyOffer,
  readKeyOffer,
} from '../../../../src/protocol/login/password-encryption.ts';
import { MsgId } from '../../../../src/protocol/tokens/msg.ts';
import type { Value } from '../../../../src/types/values.ts';
import { loadCapture } from '../../../helpers/captures.ts';
import { parseMessage } from '../../../helpers/tokens.ts';

function keyPair(modulusLength: number): { publicKey: string; privateKey: string } {
  return generateKeyPairSync('rsa', {
    modulusLength,
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

const RSA_2048 = keyPair(2048);
const RSA_1024 = keyPair(1024);
const NONCE = Buffer.from('0123456789abcdef0123456789abcdef');

function offer(publicKey: string, msgId: number = MsgId.SEC_ENCRYPT3): KeyOffer {
  return { msgId, publicKey, nonce: NONCE };
}

function decrypt(privateKey: string, ciphertext: Buffer): Buffer {
  return privateDecrypt(
    { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
    ciphertext,
  );
}

function thrown(fn: () => unknown): AseError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AseError);
    return error as AseError;
  }
  throw new Error('it did not throw');
}

describe('readKeyOffer', () => {
  it.each([
    ['isql/encrypted-password', MsgId.SEC_ENCRYPT4, 2048],
    ['jconnect/encrypted-password', MsgId.SEC_ENCRYPT3, 2048],
    ['ase157/jconnect-encrypted-password', MsgId.SEC_ENCRYPT3, 1024],
  ])('%s: MSG %i, an RSA key and a 32-byte nonce', (file, msgId, bits) => {
    const capture = loadCapture(file);
    const tokens = parseMessage(
      [capture.messages.s2c[0]?.payload ?? Buffer.alloc(0)],
      capture.byteOrder,
    );
    const msg = tokens.find((t) => t.type === 'MSG');
    const params = tokens.find((t) => t.type === 'PARAMS');
    const read = readKeyOffer(msg?.id, params?.values ?? []);
    expect(read.msgId).toBe(msgId);
    expect(read.publicKey).toMatch(
      /^-----BEGIN RSA PUBLIC KEY-----\n[\s\S]*-----END RSA PUBLIC KEY-----\n$/,
    );
    expect(read.nonce).toHaveLength(32);
    // The server's key takes a 30-byte password and gives a block of its size.
    expect(encryptWithNonce(read, Buffer.alloc(30, 'p'))).toHaveLength(bits / 8);
  });

  it('strips the NULs padding the key', () => {
    const padded = Buffer.concat([Buffer.from(RSA_2048.publicKey), Buffer.alloc(3)]);
    const read = readKeyOffer(MsgId.SEC_ENCRYPT3, [CIPHER_SUITE_RSA, padded, NONCE]);
    expect(read.publicKey).toBe(RSA_2048.publicKey);
  });

  it.each([
    [MsgId.SEC_ENCRYPT, /old password encryption scheme \(MSG 1\)/],
    [MsgId.SEC_ENCRYPT2, /old password encryption scheme \(MSG 14\)/],
    [undefined, /sent no MSG/],
    [99, /MSG 99, which this driver doesn't know/],
  ])('MSG %s: ELOGIN', (msgId, message) => {
    const error = thrown(() => readKeyOffer(msgId, []));
    expect(error.code).toBe('ELOGIN');
    expect(error.message).toMatch(message);
  });

  it('a cipher suite other than RSA: ELOGIN', () => {
    const key = Buffer.from(RSA_2048.publicKey);
    const error = thrown(() => readKeyOffer(MsgId.SEC_ENCRYPT3, [2, key, NONCE]));
    expect(error).toMatchObject({ code: 'ELOGIN', message: expect.stringMatching(/suite 2/) });
  });

  it.each<[string, Value[]]>([
    ['no parameters', []],
    ['a key that is no binary', [CIPHER_SUITE_RSA, 5, NONCE]],
    ['no nonce', [CIPHER_SUITE_RSA, Buffer.from(RSA_2048.publicKey)]],
  ])('%s: EPROTOCOL', (_, params) => {
    expect(thrown(() => readKeyOffer(MsgId.SEC_ENCRYPT3, params)).code).toBe('EPROTOCOL');
  });
});

describe('encryptWithNonce', () => {
  it('RSA-OAEP with SHA-1 of the nonce, then the secret', () => {
    const ciphertext = encryptWithNonce(offer(RSA_2048.publicKey), Buffer.from('pässwörd', 'utf8'));
    expect(ciphertext).toHaveLength(256);
    expect(decrypt(RSA_2048.privateKey, ciphertext)).toEqual(
      Buffer.concat([NONCE, Buffer.from('pässwörd', 'utf8')]),
    );
  });

  it('is randomised: the same input encrypts differently each time', () => {
    const a = encryptWithNonce(offer(RSA_2048.publicKey), Buffer.from('pw'));
    const b = encryptWithNonce(offer(RSA_2048.publicKey), Buffer.from('pw'));
    expect(a.equals(b)).toBe(false);
  });

  it.each([
    [2048, RSA_2048, 182],
    [1024, RSA_1024, 54],
  ])(
    'a %i-bit key takes %i bytes after the nonce, and refuses more with ELOGIN',
    (_, pair, most) => {
      const ciphertext = encryptWithNonce(offer(pair.publicKey), Buffer.alloc(most, 'x'));
      expect(decrypt(pair.privateKey, ciphertext)).toHaveLength(32 + most);
      const error = thrown(() => encryptWithNonce(offer(pair.publicKey), Buffer.alloc(most + 1)));
      expect(error.code).toBe('ELOGIN');
      expect(error.message).toContain(`at most ${most}`);
    },
  );

  it('a key that is no PEM: EPROTOCOL', () => {
    const error = thrown(() =>
      encryptWithNonce(offer('-----BEGIN NONSENSE-----'), Buffer.from('pw')),
    );
    expect(error.code).toBe('EPROTOCOL');
  });
});

describe('encodePasswordReply', () => {
  /** The ciphertexts in a captured reply, from the u32 lengths of its LONGBINARY values. */
  function ciphertexts(reply: Buffer, order: 'le' | 'be'): Buffer[] {
    const u32 = (at: number): number =>
      order === 'le' ? reply.readUInt32LE(at) : reply.readUInt32BE(at);
    const found: Buffer[] = [];
    // MSG (5) + PARAMFMT (17) + PARAMS token byte: the password's length.
    let at = 5 + 17 + 1;
    found.push(reply.subarray(at + 4, at + 4 + u32(at)));
    // Then MSG (5) + PARAMFMT (26) + PARAMS token byte + the empty VARCHAR.
    at += 4 + u32(at) + 5 + 26 + 2;
    found.push(reply.subarray(at + 4, at + 4 + u32(at)));
    at += 4 + u32(at);
    if (at < reply.length) {
      at += 5 + 17 + 1;
      found.push(reply.subarray(at + 4, at + 4 + u32(at)));
    }
    return found;
  }

  it.each([
    // CT-Lib, ENCRYPT4: LOGPWD3, REMPWD3, SYMKEY. It encrypts the remote
    // password a second time; we send the same ciphertext, as jConnect does.
    { file: 'isql/encrypted-password', symmetric: true, nullAllowed: false },
    // jConnect, big-endian: marks the remote server name NULL_ALLOWED.
    { file: 'jconnect/encrypted-password', symmetric: false, nullAllowed: true },
    { file: 'ase157/jconnect-encrypted-password', symmetric: false, nullAllowed: true },
  ])(
    '$file: byte for byte, but for the two ways the clients differ',
    ({ file, symmetric, nullAllowed }) => {
      const capture = loadCapture(file);
      const order = capture.byteOrder;
      const theirs = Buffer.from(capture.messages.c2s[1]?.payload ?? Buffer.alloc(0));
      const [password, remote, symmetricKey] = ciphertexts(theirs, order);
      if (password === undefined || remote === undefined) throw new Error('no ciphertexts');
      expect(symmetricKey !== undefined).toBe(symmetric);

      const ours = encodePasswordReply({ password, symmetricKey }, order);
      expect(ours).toHaveLength(theirs.length);
      // Their remote ciphertext and server-name status in ours.
      const expected = Buffer.from(theirs);
      if (!remote.equals(password)) password.copy(expected, remote.byteOffset - theirs.byteOffset);
      const status = 5 + 17 + 5 + password.length + 5 + 5 + 1;
      expect(theirs[status]).toBe(nullAllowed ? 0x20 : 0);
      expected[status] = 0;
      expect(ours.toString('hex')).toBe(expected.toString('hex'));
    },
  );

  it('LOGPWD3 and REMPWD3 only, for ENCRYPT3', () => {
    const reply = encodePasswordReply({ password: Buffer.alloc(4, 1) });
    expect(reply.toString('hex')).toBe(
      [
        '6503011f00', // MSG HAS_ARGS 31
        'ec0e000100',
        '000000000000',
        'e1ffffff7f00', // PARAMFMT: LONGBINARY
        'd7',
        '04000000',
        '01010101', // PARAMS
        '6503012000', // MSG HAS_ARGS 32
        'ec17000200',
        '000000000000',
        '27ff00',
        '000000000000',
        'e1ffffff7f00',
        'd7',
        '00',
        '04000000',
        '01010101',
      ].join(''),
    );
  });
});
