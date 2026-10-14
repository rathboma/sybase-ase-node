// TDS_MSG (0x65): a protocol-level message, used at login for the password
// encryption exchange (docs/protocol/01 §7.2) and after it, in principle,
// for connection migration (03 §11.1).

import type { ByteReader } from '../bytes/byte-reader.ts';

/** MSG status bits. */
export const MsgStatus = {
  /** PARAMFMT and PARAMS with the message's arguments follow. */
  HAS_ARGS: 0x01,
} as const;

/** The security message ids of the login negotiation (01 §7.2, spec p.257-258). */
export const MsgId = {
  /** Server: proprietary scheme, no open implementation. Treat as "server too old". */
  SEC_ENCRYPT: 1,
  SEC_LOGPWD: 2,
  SEC_REMPWD: 3,
  /** Server: RSA without a nonce. Treat as "server too old". */
  SEC_ENCRYPT2: 14,
  SEC_LOGPWD2: 15,
  SEC_SUP_CIPHER: 16,
  /** Server: cipher suite, RSA public key and nonce follow. What we answer. */
  SEC_ENCRYPT3: 30,
  /** Client: the encrypted password. */
  SEC_LOGPWD3: 31,
  /** Client: the remote-server passwords. */
  SEC_REMPWD3: 32,
  /** Client: the session key of ENCRYPT4. */
  SEC_SYMKEY: 34,
  /** Server: as ENCRYPT3, when capability 106 (command encryption) was requested. */
  SEC_ENCRYPT4: 35,
} as const;

export interface MsgToken {
  readonly type: 'MSG';
  /** {@link MsgStatus} bits. */
  readonly status: number;
  /** A {@link MsgId}, for the messages we know. */
  readonly id: number;
}

/** `u8 status`, `u16 id`. */
export function decodeMsg(reader: ByteReader): MsgToken {
  const status = reader.u8();
  const id = reader.u16();
  return { type: 'MSG', status, id };
}
