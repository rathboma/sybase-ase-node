// The password-encryption exchange of a login (docs/protocol/01 §7.2): the
// server's key offer after LOGINACK(NEGOTIATE), and the client's answer,
// the password encrypted with RSA-OAEP. ENCRYPT3 is what we ask for;
// ENCRYPT4 is the same plus a session key, which we send but never use.

import { constants, createPublicKey, publicEncrypt } from 'node:crypto';
import { AseError } from '../../errors.ts';
import { DataType } from '../../types/datatypes.ts';
import type { Value } from '../../types/values.ts';
import type { ByteOrder } from '../bytes/byte-reader.ts';
import { ByteWriter } from '../bytes/byte-writer.ts';
import { TokenCode } from '../tokens/index.ts';
import { MsgId, MsgStatus } from '../tokens/msg.ts';

/** The cipher suite in the server's offer: RSA, the only one ASE sends. */
export const CIPHER_SUITE_RSA = 1;

/** The bytes of the AES-256 session key ENCRYPT4 wants (01 §7.2). */
export const SYMMETRIC_KEY_LENGTH = 32;

/** What OAEP with SHA-1 takes from every block: two digests and two bytes (RFC 8017 §7.1.1). */
const OAEP_SHA1_OVERHEAD = 2 * 20 + 2;

/** The largest LONGBINARY the formats announce, as CT-Lib and FreeTDS do. */
const LONGBINARY_MAX = 0x7fffffff;

/** The server's offer: an RSA public key and a nonce to encrypt with the secret. */
export interface KeyOffer {
  /** {@link MsgId}`.SEC_ENCRYPT3`, or `SEC_ENCRYPT4`, which also wants a session key. */
  readonly msgId: number;
  /** PEM, `-----BEGIN RSA PUBLIC KEY-----` (PKCS#1). */
  readonly publicKey: string;
  readonly nonce: Buffer;
}

/**
 * Reads the server's negotiation message: MSG `msgId` with the PARAMS
 * `cipher suite, PEM key, nonce`. MSG 1 and 14 (older schemes no open
 * client implements) and anything else this driver can't answer throw an
 * `ELOGIN`; parameters of the wrong shape, `EPROTOCOL`.
 */
export function readKeyOffer(msgId: number | undefined, params: readonly Value[]): KeyOffer {
  if (msgId !== MsgId.SEC_ENCRYPT3 && msgId !== MsgId.SEC_ENCRYPT4) {
    throw new AseError('ELOGIN', unsupportedMessage(msgId));
  }
  const [suite, key, nonce] = params;
  if (!(params.length === 3 && Buffer.isBuffer(key) && Buffer.isBuffer(nonce))) {
    throw new AseError('EPROTOCOL', `MSG ${msgId} came without a cipher suite, key and nonce`);
  }
  if (suite !== CIPHER_SUITE_RSA) {
    throw new AseError(
      'ELOGIN',
      `the server offers password cipher suite ${String(suite)}, not RSA`,
    );
  }
  // The PEM may be NUL-padded (01 §7.2).
  return { msgId, publicKey: key.toString('latin1').replace(/\0+$/, ''), nonce };
}

function unsupportedMessage(msgId: number | undefined): string {
  switch (msgId) {
    case undefined:
      return 'the server wants to negotiate the login but sent no MSG saying what';
    case MsgId.SEC_ENCRYPT:
    case MsgId.SEC_ENCRYPT2:
      return `the server offers only an old password encryption scheme (MSG ${msgId}), which this driver doesn't support: ASE 15.0.2 and later offer the current one`;
    default:
      return `the server wants to negotiate the login with MSG ${msgId}, which this driver doesn't know`;
  }
}

/**
 * RSA-OAEP, SHA-1 for the digest and MGF1, empty label, of `nonce ‖
 * secret` (01 §7.2). Throws `ELOGIN` when the two don't fit the key: 182
 * bytes of secret with a 2048-bit key, 54 with a 1024-bit one.
 */
export function encryptWithNonce(offer: KeyOffer, secret: Uint8Array): Buffer {
  let key: ReturnType<typeof createPublicKey>;
  try {
    key = createPublicKey(offer.publicKey);
  } catch (cause) {
    throw new AseError('EPROTOCOL', "the server's public key can't be read", { cause });
  }
  const room = (key.asymmetricKeyDetails?.modulusLength ?? 0) / 8 - OAEP_SHA1_OVERHEAD;
  const fits = room - offer.nonce.length;
  if (secret.length > fits) {
    throw new AseError(
      'ELOGIN',
      `the password is ${secret.length} bytes; the server's key can encrypt at most ${Math.max(fits, 0)}`,
    );
  }
  return publicEncrypt(
    { key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
    Buffer.concat([offer.nonce, secret]),
  );
}

export interface PasswordReply {
  /** {@link encryptWithNonce} of the password. */
  readonly password: Uint8Array;
  /** For an ENCRYPT4 offer: {@link encryptWithNonce} of a random session key. */
  readonly symmetricKey?: Uint8Array | undefined;
}

/**
 * The client's answer to the offer, one message to send as packet type
 * NORMAL in the login's 512-byte packets (01 §7.2): MSG 31 with the
 * encrypted password; MSG 32 with the remote-server passwords, one
 * "universal" entry with an empty server name and the same ciphertext, as
 * every reference client sends; for ENCRYPT4, MSG 34 with the session key.
 * The formats are PARAMFMT, never PARAMFMT2.
 */
export function encodePasswordReply(reply: PasswordReply, byteOrder: ByteOrder = 'le'): Buffer {
  const w = new ByteWriter(byteOrder, 1024);
  message(w, MsgId.SEC_LOGPWD3);
  paramFormat(w, [longBinaryFormat]);
  w.u8(TokenCode.PARAMS);
  longBinary(w, reply.password);

  message(w, MsgId.SEC_REMPWD3);
  paramFormat(w, [varCharFormat, longBinaryFormat]);
  w.u8(TokenCode.PARAMS).u8(0); // the server name: empty
  longBinary(w, reply.password);

  if (reply.symmetricKey !== undefined) {
    message(w, MsgId.SEC_SYMKEY);
    paramFormat(w, [longBinaryFormat]);
    w.u8(TokenCode.PARAMS);
    longBinary(w, reply.symmetricKey);
  }
  return w.toBuffer();
}

/** MSG: a u8 length (3), status HAS_ARGS, the u16 id. */
function message(w: ByteWriter, id: number): void {
  w.u8(TokenCode.MSG).u8(3).u8(MsgStatus.HAS_ARGS).u16(id);
}

/**
 * PARAMFMT: a u16 length, a u16 count, then per parameter an empty name,
 * status 0, usertype 0, the datatype with its length information and an
 * empty locale.
 */
function paramFormat(w: ByteWriter, formats: readonly ((w: ByteWriter) => void)[]): void {
  w.u8(TokenCode.PARAMFMT);
  const at = w.length;
  w.u16(0).u16(formats.length);
  for (const format of formats) {
    w.u8(0).u8(0).u32(0);
    format(w);
    w.u8(0);
  }
  w.setU16(at, w.length - at - 2);
}

function longBinaryFormat(w: ByteWriter): void {
  w.u8(DataType.LONGBINARY).u32(LONGBINARY_MAX);
}

function varCharFormat(w: ByteWriter): void {
  w.u8(DataType.VARCHAR).u8(255);
}

function longBinary(w: ByteWriter, data: Uint8Array): void {
  w.u32(data.length).bytes(data);
}
