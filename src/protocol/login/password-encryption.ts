// The password-encryption exchange of a login (docs/protocol/01 §7.2): the
// server's key offer after LOGINACK(NEGOTIATE), and the client's answer,
// the password encrypted with RSA-OAEP. ENCRYPT3 is what we ask for;
// ENCRYPT4 is the same plus a session key, which we send but never use.

import { constants, createPublicKey, publicEncrypt } from 'node:crypto';
import { AseError } from '../../errors.ts';
import { DataType, MAX_DECLARED_LENGTH, type TypeInfo } from '../../types/datatypes.ts';
import type { Value } from '../../types/values.ts';
import type { ByteOrder } from '../bytes/byte-reader.ts';
import { ByteWriter } from '../bytes/byte-writer.ts';
import { TokenCode } from '../tokens/index.ts';
import { MsgId, MsgStatus } from '../tokens/msg.ts';
import type { ParamFormat } from '../tokens/paramfmt.ts';
import { encodeParamTokens, type RequestParam } from '../tokens/params.ts';

/** The cipher suite in the server's offer: RSA, the only one ASE sends. */
export const CIPHER_SUITE_RSA = 1;

/** The bytes of the AES-256 session key ENCRYPT4 wants (01 §7.2). */
export const SYMMETRIC_KEY_LENGTH = 32;

/** What OAEP with SHA-1 takes from every block: two digests and two bytes (RFC 8017 §7.1.1). */
const OAEP_SHA1_OVERHEAD = 2 * 20 + 2;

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
      return `the server offers only an old password encryption scheme (MSG ${msgId}), which this driver doesn't support: ASE 15.0.2 and later offer the current one. Set passwordEncryption: 'prefer' to log in with the password in clear instead`;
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
  const parts: Uint8Array[] = [];
  const send = (id: number, params: readonly RequestParam[]): void => {
    parts.push(message(id, byteOrder), ...encodeParamTokens(params, { byteOrder, ...NARROW }));
  };
  send(MsgId.SEC_LOGPWD3, [longBinary(reply.password, byteOrder)]);
  // The server name: empty.
  send(MsgId.SEC_REMPWD3, [EMPTY_SERVER_NAME, longBinary(reply.password, byteOrder)]);
  if (reply.symmetricKey !== undefined) {
    send(MsgId.SEC_SYMKEY, [longBinary(reply.symmetricKey, byteOrder)]);
  }
  return Buffer.concat(parts);
}

/** MSG: a u8 length (3), status HAS_ARGS, the u16 id. */
function message(id: number, byteOrder: ByteOrder): Buffer {
  return new ByteWriter(byteOrder, 5)
    .u8(TokenCode.MSG)
    .u8(3)
    .u8(MsgStatus.HAS_ARGS)
    .u16(id)
    .toBuffer();
}

/**
 * PARAMFMT, never PARAMFMT2 (01 §7.2): `allowWide: false` is what holds
 * the reply to it, so don't swap in the session's options. The names and
 * locales are empty, so any charset encodes them.
 */
const NARROW = { encodeText: (text: string) => Buffer.from(text, 'latin1'), allowWide: false };

/** An unnamed parameter: status 0, usertype 0, no locale. */
function unnamed(info: TypeInfo): ParamFormat {
  return { name: '', status: 0, userType: 0, locale: '', ...info };
}

function longBinary(data: Uint8Array, byteOrder: ByteOrder): RequestParam {
  return {
    format: unnamed({ dataType: DataType.LONGBINARY, length: MAX_DECLARED_LENGTH }),
    data: new ByteWriter(byteOrder, 4 + data.length).u32(data.length).bytes(data).toBuffer(),
  };
}

const EMPTY_SERVER_NAME: RequestParam = {
  format: unnamed({ dataType: DataType.VARCHAR, length: 255 }),
  data: Uint8Array.of(0),
};
