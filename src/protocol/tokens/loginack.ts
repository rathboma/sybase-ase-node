// TDS_LOGINACK (0xAD): the server's answer to a login (docs/protocol/01 §6.2).

import type { ByteReader } from '../bytes/byte-reader.ts';
import { readText8 } from './text.ts';
import type { ParseContext } from './token-stream-parser.ts';

/** LOGINACK statuses (spec p.249). Compare {@link loginStatus}, not the raw status. */
export const LoginStatus = {
  SUCCEED: 5,
  FAIL: 6,
  /** The server wants to negotiate first: password encryption (01 §7.2). */
  NEGOTIATE: 7,
} as const;

/** ORed into the status when the server acknowledges a security session (01 §6.2: LIVE 0x86). */
export const LOGIN_SECSESS_ACK = 0x80;

export interface LoginAckToken {
  readonly type: 'LOGINACK';
  /** As sent: a {@link LoginStatus}, possibly with {@link LOGIN_SECSESS_ACK} ORed in. */
  readonly status: number;
  /** Dotted, `5.0.0.0` for TDS 5.0. */
  readonly tdsVersion: string;
  /** The server program, `ASE`. */
  readonly programName: string;
  /** Its version, dotted: `16.0.3.2` for ASE 16.0 SP03 PL02. */
  readonly programVersion: string;
}

/** `u8 status`, `u8[4]` TDS version, `u8` length + program name, `u8[4]` program version. */
export function decodeLoginAck(reader: ByteReader, ctx: ParseContext): LoginAckToken {
  const status = reader.u8();
  const tdsVersion = readVersion(reader);
  const programName = readText8(reader, ctx);
  const programVersion = readVersion(reader);
  return { type: 'LOGINACK', status, tdsVersion, programName, programVersion };
}

/** The status without {@link LOGIN_SECSESS_ACK}: one of {@link LoginStatus} from a sane server. */
export function loginStatus(token: LoginAckToken): number {
  return token.status & ~LOGIN_SECSESS_ACK;
}

function readVersion(reader: ByteReader): string {
  const parts = [reader.u8(), reader.u8(), reader.u8(), reader.u8()];
  return parts.join('.');
}
