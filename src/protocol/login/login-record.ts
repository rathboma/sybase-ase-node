// The 568-byte login record and the login message it starts
// (docs/protocol/01 §4, §5): what the client sends first, as packet type
// 0x02 in 512-byte packets.

import { type Charset, DEFAULT_CHARSET } from '../../charset/index.ts';
import { version } from '../../version.ts';
import type { ByteOrder } from '../bytes/byte-reader.ts';
import {
  CANONICAL_CAPABILITIES,
  type Capabilities,
  encodeCapabilityToken,
} from '../capabilities.ts';

/** `lseclogin` bits (01 §4.4). */
export const SecLogin = {
  /** A proprietary cipher (MSG 1). Unsupported. */
  ENCRYPT: 0x01,
  /** Probe/backup-server only. */
  CHALLENGE: 0x02,
  LABELS: 0x04,
  APPDEFINED: 0x08,
  /** Kerberos/GSS security session. Out of scope (01 §7.4). */
  SECSESS: 0x10,
  /** RSA without a nonce (MSG 14). Unsupported. */
  ENCRYPT2: 0x20,
  /** RSA-OAEP with a nonce (MSG 30): what we implement. */
  ENCRYPT3: 0x80,
} as const;

/**
 * `lseclogin` for an encrypted password, as CT-Lib, go-dblib and thda send
 * it. The server picks the strongest scheme it supports, ENCRYPT3 on every
 * ASE from 15.0.2 (01 §4.4, §7.2).
 */
export const ENCRYPTED_PASSWORD_SECLOGIN: number =
  SecLogin.ENCRYPT | SecLogin.ENCRYPT2 | SecLogin.ENCRYPT3;

export const LOGIN_RECORD_LENGTH = 568;

/**
 * The bytes of a password that count. `lpw` holds 30, and ASE 16 keeps no
 * more: `create login` with a longer password stores its first 30 bytes,
 * which then log in, plaintext or encrypted, while the whole of it is
 * refused (01 §7.1).
 */
export const MAX_PASSWORD_LENGTH = 30;

export interface LoginRecordOptions {
  /** Login name, at most 30 bytes in `charset`. */
  readonly user: string;
  /**
   * Plaintext password, in `charset`; only its first 30 bytes are sent, the
   * most ASE keeps. Not sent here when `encryptPassword` is on.
   */
  readonly password?: string;
  /**
   * Ask to negotiate an encrypted password (01 §7.2): `lpw` and `lrempw`
   * stay empty and `lseclogin` is {@link ENCRYPTED_PASSWORD_SECLOGIN}.
   * Default off: the session layer decides.
   */
  readonly encryptPassword?: boolean;
  /** Client host name (`sysprocesses.hostname`). Default empty. */
  readonly hostName?: string;
  /** Client process id, as text (`sysprocesses.hostprocess`). Default empty. */
  readonly hostProcess?: string;
  /** Application name (`sysprocesses.program_name`). Default `sybase-ase-node`. */
  readonly appName?: string;
  /** The server's interfaces-file name. ASE ignores it. Default empty. */
  readonly serverName?: string;
  /** Client library name, at most 10 bytes. Default `ase-node`. */
  readonly programName?: string;
  /** Client library version, 4 bytes. Default: this package's version. */
  readonly programVersion?: readonly [number, number, number, number];
  /** Message language. Default empty: the login's default language, as CT-Lib asks. */
  readonly language?: string;
  /**
   * Client character set: its name goes in `lcharset`, and a plaintext
   * password is encoded in it. Default `utf8` (D3).
   */
  readonly charset?: Charset;
  /**
   * Requested packet size, 512-65535. Default 512 which, with
   * REQ_SRVPKTSIZE, lets the server pick its default (01 §3). Asking for
   * more than the server's maximum fails the login.
   */
  readonly packetSize?: number;
  /** Session byte order. Default little-endian (D2). */
  readonly byteOrder?: ByteOrder;
}

export const DEFAULT_APP_NAME = 'sybase-ase-node';
export const DEFAULT_PROGRAM_NAME = 'ase-node';
export const DEFAULT_LOGIN_PACKET_SIZE = 512;

/** The byte-order fields, `lint2` to `ldate4` (01 §4.1, §4.2). `lchar` is ASCII either way. */
const ORDER_FIELDS = {
  le: { int2: 3, int4: 1, flt: 10, date: 9, flt4: 13, date4: 17 },
  be: { int2: 2, int4: 0, flt: 4, date: 8, flt4: 12, date4: 16 },
} as const;

const CHAR_ASCII = 6;

/** `ltds`: TDS 5.0.0.0. */
const TDS_VERSION = [5, 0, 0, 0] as const;

/**
 * The login message: the login record followed by the CAPABILITY token
 * (01 §4, §5). Send it as packet type 0x02 (`PacketType.LOGIN`) in 512-byte
 * packets.
 */
export function encodeLoginMessage(
  options: LoginRecordOptions,
  capabilities: Capabilities = CANONICAL_CAPABILITIES,
): Buffer {
  return Buffer.concat([
    encodeLoginRecord(options),
    encodeCapabilityToken(capabilities, options.byteOrder),
  ]);
}

/**
 * The 568-byte login record (01 §4.1). Each string field is a zero-padded
 * array followed by a u8 "used length". The language and charset names are
 * Latin-1; every other string is in the client charset (01 §6.3, §7.1).
 *
 * Fields that change what the login means must fit, or this throws a
 * `RangeError`: the user name in the client charset, the language and
 * charset names in Latin-1; the password must fit the client charset, and
 * is cut to {@link MAX_PASSWORD_LENGTH}. Descriptive fields (host,
 * process, app, server and program names) are cut to fit, with `?` for
 * characters the client charset can't hold.
 */
export function encodeLoginRecord(options: LoginRecordOptions): Buffer {
  const {
    user,
    password = '',
    encryptPassword = false,
    hostName = '',
    hostProcess = '',
    appName = DEFAULT_APP_NAME,
    serverName = '',
    programName = DEFAULT_PROGRAM_NAME,
    programVersion = packageVersion(),
    language = '',
    charset = DEFAULT_CHARSET,
    packetSize = DEFAULT_LOGIN_PACKET_SIZE,
    byteOrder = 'le',
  } = options;

  if (!(Number.isInteger(packetSize) && packetSize >= 512 && packetSize <= 0xffff)) {
    throw new RangeError(`packet size ${packetSize} is outside 512-65535`);
  }
  if (!(programVersion.length === 4 && programVersion.every(isByte))) {
    throw new RangeError(`program version ${programVersion.join('.')} is not 4 bytes`);
  }
  const order = ORDER_FIELDS[byteOrder];
  const pw = encryptPassword ? EMPTY : passwordBytes(password, charset);

  const record = Buffer.alloc(LOGIN_RECORD_LENGTH);
  let at = 0;
  const field = (bytes: Uint8Array, size: number): void => {
    record.set(bytes, at);
    record[at + size] = bytes.length;
    at += size + 1;
  };
  const u8 = (...values: number[]): void => {
    record.set(values, at);
    at += values.length;
  };

  field(descriptive(hostName, 30, charset), 30); // 0 lhostname, 30 lhostnlen
  field(userBytes(user, charset), 30); // 31 lusername, 61 lusernlen
  field(pw, 30); // 62 lpw, 92 lpwnlen
  field(descriptive(hostProcess, 30, charset), 30); // 93 lhostproc, 123 lhplen
  u8(order.int2, order.int4, CHAR_ASCII, order.flt, order.date); // 124 lint2 lint4 lchar lflt ldate
  u8(1); // 129 lusedb: report `use` as ENVCHANGE (01 §4.1 note 1)
  u8(1); // 130 ldmpld, as CT-Lib (note 2)
  u8(0); // 131 linterfacespare
  u8(0); // 132 ltype: an ordinary client
  at += 4; // 133 lbufsize: "never specified by TDS"
  at += 3; // 137 lspare
  field(descriptive(appName, 30, charset), 30); // 140 lappname, 170 lappnlen
  field(descriptive(serverName, 30, charset), 30); // 171 lservname, 201 lservnlen
  // 202 lrempw, 457 lrempwlen: one "universal" remote password, an entry
  // with an empty server name, as CT-Lib and jConnect send it (01 §4.3).
  if (pw.length > 0) {
    record[at + 1] = pw.length;
    record.set(pw, at + 2);
    record[at + 255] = pw.length + 2;
  }
  at += 256;
  u8(...TDS_VERSION); // 458 ltds
  field(descriptive(programName, 10, charset), 10); // 462 lprogname, 472 lprognlen
  u8(...programVersion); // 473 lprogvers
  u8(0); // 477 lnoshort: keep 4-byte datetime, money and real
  u8(order.flt4, order.date4); // 478 lflt4 ldate4
  field(exact('language', language, 30), 30); // 480 llanguage, 510 llanglen
  u8(1); // 511 lsetlang: report language changes
  at += 2; // 512 loldsecure: must be zero
  u8(encryptPassword ? ENCRYPTED_PASSWORD_SECLOGIN : 0); // 514 lseclogin
  u8(0); // 515 lsecbulk
  u8(0); // 516 lhalogin: no HA, no redirect: we can't follow one (01 §4.5)
  at += 6; // 517 lhasessionid
  at += 2; // 523 lsecspare
  field(exact('charset', charset.name, 30), 30); // 525 lcharset, 555 lcharsetlen
  u8(1); // 556 lsetcharset: report charset changes
  field(Buffer.from(String(packetSize), 'latin1'), 6); // 557 lpacketsize, 563 lpacketsizelen
  at += 4; // 564 ldummy
  if (at !== LOGIN_RECORD_LENGTH) throw new Error(`login record layout ends at ${at}`);
  return record;
}

const EMPTY = Buffer.alloc(0);

/**
 * What the server checks of `password`: its first
 * {@link MAX_PASSWORD_LENGTH} bytes in the client charset, plaintext or
 * encrypted. ASE
 * stores a password in its own charset and logs it in only when the
 * client's needs no conversion: a non-ASCII password works with a utf8
 * client on a utf8 server, and needs an iso_1 client on an iso_1 server, as
 * SAP's isql does (01 §7.1, LIVE). Throws a `RangeError` for a password
 * the charset can't hold.
 */
export function passwordBytes(password: string, charset: Charset = DEFAULT_CHARSET): Buffer {
  let bytes: Buffer;
  try {
    bytes = charset.encode(password);
  } catch {
    // Not the codec's message, which may quote the password.
    throw new RangeError(`password has characters outside ${charset.name}`);
  }
  return bytes.subarray(0, MAX_PASSWORD_LENGTH);
}

/**
 * The login name in the client charset, which ASE converts it from to the
 * server's before it looks the login up (01 §6.3, LIVE): Latin-1 bytes
 * fail on a utf8 server with a utf8 client. A `RangeError` for a name the
 * charset can't hold or longer than 30 bytes.
 */
function userBytes(user: string, charset: Charset): Buffer {
  let bytes: Buffer;
  try {
    bytes = charset.encode(user);
  } catch (error) {
    throw new RangeError(`user name has characters outside ${charset.name}`, { cause: error });
  }
  if (bytes.length > 30) {
    throw new RangeError(
      `user name is ${bytes.length} bytes in ${charset.name}; the login record holds 30`,
    );
  }
  return bytes;
}

/** A field that must arrive as given. */
function exact(name: string, value: string, size: number): Buffer {
  const bytes = latin1(name, value);
  if (bytes.length > size) {
    throw new RangeError(`${name} is ${bytes.length} bytes; the login record holds ${size}`);
  }
  return bytes;
}

function latin1(name: string, value: string): Buffer {
  if (/[^\0-\xff]/.test(value)) throw new RangeError(`${name} has characters outside Latin-1`);
  return Buffer.from(value, 'latin1');
}

/**
 * A field only shown to people, in the client charset, which ASE converts
 * it from (01 §6.3, LIVE), cut to fit at a character boundary. `?` for a
 * character the charset can't hold, and for one it holds in more than a
 * byte: ASE keeps the length from before the conversion, so a name that
 * shrinks (UTF-8 to iso_1) shows junk after it, where `?` shows nothing
 * wrong but the `?` (LIVE).
 */
function descriptive(value: string, size: number, charset: Charset): Buffer {
  const parts: Buffer[] = [];
  let length = 0;
  for (const character of value) {
    let bytes: Buffer;
    try {
      bytes = charset.encode(character);
    } catch {
      bytes = QUESTION_MARK;
    }
    if (bytes.length > 1) bytes = QUESTION_MARK;
    if (length + bytes.length > size) break;
    parts.push(bytes);
    length += bytes.length;
  }
  return Buffer.concat(parts, length);
}

const QUESTION_MARK = Buffer.from('?', 'latin1');

function isByte(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0xff;
}

/** `1.2.3` → 1.2.3.0, each part capped at 255. */
function packageVersion(): [number, number, number, number] {
  const [major = 0, minor = 0, patch = 0] = version.split(/[.-]/).map((part) => Number(part));
  const byte = (n: number): number => (Number.isInteger(n) ? Math.min(n, 0xff) : 0);
  return [byte(major), byte(minor), byte(patch), 0];
}
