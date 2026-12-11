// The login exchange (docs/protocol/01 §6-7): the login message, the
// server's answer and what it means, the answer to its key offer (the
// password reply), and an expired password's change. The session sends
// and receives, through the callback it gives; this decides what to send
// and what the answers mean.

import { randomBytes } from 'node:crypto';
import type { Charset } from '../charset/index.ts';
import { AseError, ServerError, type ServerMessage } from '../errors.ts';
import type { ByteOrder } from '../protocol/bytes/byte-reader.ts';
import { type Capabilities, capabilitiesFromToken } from '../protocol/capabilities.ts';
import {
  encodePasswordReply,
  encryptWithNonce,
  readKeyOffer,
  SYMMETRIC_KEY_LENGTH,
} from '../protocol/login/password-encryption.ts';
import { PacketType } from '../protocol/packet.ts';
import type { Token } from '../protocol/tokens/decoders.ts';
import { type LoginAckToken, LoginStatus, loginStatus } from '../protocol/tokens/loginack.ts';
import { MsgId } from '../protocol/tokens/msg.ts';
import type { Value } from '../types/values.ts';
import { isDone, isErrorMessage, serverMessages } from './messages.ts';
import type { PasswordEncryption } from './types.ts';

/** EED: the password has expired, but the login is allowed, to change it (01 §7.4). */
export const PASSWORD_EXPIRED = 4022;

/** Sends one message of the login and resolves with the tokens of its answer, up to EOM. */
export type LoginExchange = (type: number, payload: Uint8Array) => Promise<readonly Token[]>;

/** How {@link logIn} answers a negotiation. */
export interface LoginOptions {
  /** The login message asked to encrypt the password. */
  readonly encrypted: boolean;
  readonly passwordEncryption: PasswordEncryption;
  readonly byteOrder: ByteOrder;
  /** The password in the client charset, encoded only once the server offers its key. */
  password(): Uint8Array;
}

/**
 * Sends the login message and reads the answer (01 §6). When the server
 * negotiates, answers its key offer with the encrypted password and reads
 * the answer to that (01 §7.2); the negotiation's messages go to `heard`
 * first. Resolves with the success, or `retryInClear` when the server
 * offers only an old encryption scheme and `passwordEncryption` is
 * `prefer`; otherwise throws the refusal.
 */
export async function logIn(
  exchange: LoginExchange,
  message: Uint8Array,
  options: LoginOptions,
  heard: (messages: readonly ServerMessage[]) => void,
): Promise<LoginSuccess | 'retryInClear'> {
  let outcome = interpretLoginResponse(await exchange(PacketType.LOGIN, message));
  if (outcome.kind === 'negotiate') {
    heard(outcome.messages);
    const { msgId } = outcome;
    if (!options.encrypted) {
      throw new AseError(
        'ELOGIN',
        `the server wants to negotiate the login (MSG ${msgId ?? 'missing'}) though the password was sent in clear`,
      );
    }
    const old = msgId === MsgId.SEC_ENCRYPT || msgId === MsgId.SEC_ENCRYPT2;
    if (old && options.passwordEncryption === 'prefer') return 'retryInClear';
    const reply = passwordReply(outcome, options.password(), options.byteOrder);
    outcome = interpretLoginResponse(await exchange(PacketType.NORMAL, reply));
    if (outcome.kind === 'negotiate') {
      throw new AseError('EPROTOCOL', 'the server negotiated the login a second time');
    }
  }
  if (outcome.kind === 'failure') throw outcome.error;
  return outcome;
}

/**
 * The SQL that changes an expired password (01 §7.4): `sp_password`, the
 * passwords quoted. A non-ASCII new password is refused (`ECHARSET`) when
 * the session charset isn't the server's (`server`) and the server's isn't
 * utf8: ASE would store it converted, then compare the next login's bytes
 * unconverted, so the same options couldn't log in with it (01 §7.1,
 * LIVE). So is a password the session charset can't hold.
 */
export function passwordChangeSql(
  password: string,
  newPassword: string,
  charset: Charset,
  server: string | undefined,
): string {
  const { name } = charset;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the ASCII range
  const ascii = /^[\x00-\x7f]*$/.test(newPassword);
  if (!ascii && server !== undefined && server !== name && server !== 'utf8') {
    throw new AseError(
      'ECHARSET',
      `a non-ASCII newPassword set over a ${name} session on a server whose charset is ${server} couldn't be logged in with: connect with charset '${server}' to set it`,
    );
  }
  try {
    charset.encode(`${password}${newPassword}`);
  } catch {
    // Not the codec's message, which may quote a password.
    throw new AseError('ECHARSET', `the passwords can't be sent in the session charset ${name}`);
  }
  const quote = (text: string): string => `'${text.replaceAll("'", "''")}'`;
  return `exec sp_password ${quote(password)}, ${quote(newPassword)}`;
}

export type LoginOutcome = LoginSuccess | LoginNegotiation | LoginFailure;

export interface LoginSuccess {
  readonly kind: 'success';
  readonly ack: LoginAckToken;
  /** What the server granted of what we asked: its CAPABILITY echo, or nothing if it sent none. */
  readonly capabilities: Capabilities;
  /**
   * The final DONE's count. It isn't flagged as a count, but it is the
   * session's spid on ASE 16.0 and 15.7, plaintext or encrypted (01 §6.2,
   * LIVE; the integration tests check it against `@@spid`).
   */
  readonly spid: number;
  /** Information and warnings, errors included: they don't fail a login by themselves. */
  readonly messages: readonly ServerMessage[];
}

/** The server wants to negotiate before it decides: password encryption (01 §7.2). */
export interface LoginNegotiation {
  readonly kind: 'negotiate';
  readonly ack: LoginAckToken;
  /** The MSG id saying what to negotiate (`MsgId.SEC_ENCRYPT3`...), if a MSG came. */
  readonly msgId: number | undefined;
  /** The values of the PARAMS after the MSG: for ENCRYPT3, cipher suite, public key and nonce. */
  readonly params: readonly Value[];
  readonly messages: readonly ServerMessage[];
}

export interface LoginFailure {
  readonly kind: 'failure';
  /**
   * A `ServerError` with code `ELOGIN` standing for the first error the
   * server gave, all its messages attached; an `AseError` with code
   * `ELOGIN` when it gave none; `EPROTOCOL` for an answer that is no login
   * response.
   */
  readonly error: AseError;
  readonly messages: readonly ServerMessage[];
}

/**
 * Reads one login response message. Success is `LOGINACK.status & 0x7F ==
 * 5`, whatever else came: an error-severity EED or `DONE_ERROR` beside a
 * successful LOGINACK (an unknown language, say) leaves a working session
 * (01 §6.2). Status 6 is a refusal, 7 a negotiation. The tokens' order
 * doesn't matter: ASE sends ENVCHANGE and EED before LOGINACK, and with
 * request capability 106 even a key exchange (01 §6.1).
 */
export function interpretLoginResponse(tokens: readonly Token[]): LoginOutcome {
  const messages = serverMessages(tokens);
  const acks = tokens.filter((t) => t.type === 'LOGINACK');
  const ack = acks.at(-1);
  if (ack === undefined) {
    const error = refusal(messages);
    return {
      kind: 'failure',
      error: error ?? new AseError('EPROTOCOL', 'the server answered the login without a LOGINACK'),
      messages,
    };
  }

  const status = loginStatus(ack);
  switch (status) {
    case LoginStatus.SUCCEED: {
      const capability = tokens.find((t) => t.type === 'CAPABILITY');
      const capabilities =
        capability === undefined
          ? { request: new Set<number>(), response: new Set<number>() }
          : capabilitiesFromToken(capability);
      const spid = tokens.filter(isDone).at(-1)?.count ?? 0;
      return { kind: 'success', ack, capabilities, spid, messages };
    }
    case LoginStatus.FAIL:
      return {
        kind: 'failure',
        error: refusal(messages) ?? new AseError('ELOGIN', 'the server refused the login'),
        messages,
      };
    case LoginStatus.NEGOTIATE: {
      const msgId = tokens.find((t) => t.type === 'MSG')?.id;
      const params = tokens.find((t) => t.type === 'PARAMS')?.values ?? [];
      return { kind: 'negotiate', ack, msgId, params, messages };
    }
    default:
      return {
        kind: 'failure',
        error: new AseError('EPROTOCOL', `LOGINACK status 0x${ack.status.toString(16)} is unknown`),
        messages,
      };
  }
}

/**
 * The error a refused login stands for: the first error-severity message
 * (4002 "Login failed.", or a more specific error before it, such as 1640
 * password encryption required). When that is 4002 and a message came
 * before it, whatever its severity, that one says why, and its text is
 * added: 4024, a packet size the server refuses, is severity 10 (LIVE,
 * 16.0 and 15.7). The number stays 4002.
 */
function refusal(messages: readonly ServerMessage[]): ServerError | undefined {
  const index = messages.findIndex(isErrorMessage);
  const error = messages[index];
  if (error === undefined) return undefined;
  const reason = error.number === LOGIN_FAILED ? messages[index - 1] : undefined;
  const headline =
    reason === undefined
      ? error
      : { ...error, message: `${error.message.replace(/\.$/, '')}: ${reason.message}` };
  return new ServerError(headline, { code: 'ELOGIN', messages });
}

/** EED: the login was refused, whatever the reason. */
const LOGIN_FAILED = 4002;

/** EED 1638: "Execution of login script '...' failed with last error = N." (01 §6.4). */
export const LOGIN_SCRIPT_FAILED = 1638;

/**
 * The error a failed login script stands for, if `messages`, those of a
 * message that ended without a final DONE while the session was opening,
 * say one failed: `ELOGIN` for the 1638, `earlier` and `messages`
 * attached. `undefined` otherwise (a protocol error, then).
 *
 * ASE runs a login's login script (`sp_modifylogin ... 'login script'`)
 * after its login response; when the script fails, it sends one message
 * more, unasked, a lone EED 1638 with no DONE, and closes the connection
 * (01 §6.4, LIVE). That message comes whenever the script ends: in the
 * same read as the login response, before the driver's next request, or
 * where that request's answer should be.
 */
export function loginScriptFailure(
  messages: readonly ServerMessage[],
  earlier: readonly ServerMessage[],
): ServerError | undefined {
  const failed = messages.find((m) => m.number === LOGIN_SCRIPT_FAILED && isErrorMessage(m));
  if (failed === undefined) return undefined;
  return new ServerError(failed, { code: 'ELOGIN', messages: [...earlier, ...messages] });
}

/**
 * The answer to the server's key offer (01 §7.2): the password's first 30
 * bytes (`password`, in the client charset), and for ENCRYPT4 a random
 * session key, each encrypted with the nonce. Sent like the login, in
 * 512-byte packets.
 */
export function passwordReply(
  negotiation: LoginNegotiation,
  password: Uint8Array,
  byteOrder: ByteOrder,
): Buffer {
  const offer = readKeyOffer(negotiation.msgId, negotiation.params);
  const encrypted = encryptWithNonce(offer, password);
  const symmetricKey =
    offer.msgId === MsgId.SEC_ENCRYPT4
      ? encryptWithNonce(offer, randomBytes(SYMMETRIC_KEY_LENGTH))
      : undefined;
  return encodePasswordReply({ password: encrypted, symmetricKey }, byteOrder);
}
