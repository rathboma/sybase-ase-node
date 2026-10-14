// TDS_ENVCHANGE (0xE3): the server changed a session setting
// (docs/protocol/03 §7.1, 01 §6.2).

import type { ByteReader } from '../bytes/byte-reader.ts';
import { readText8 } from './text.ts';
import type { ParseContext } from './token-stream-parser.ts';

/** What an ENVCHANGE entry says changed (spec p.223). */
export const EnvChangeType = {
  DATABASE: 1,
  LANGUAGE: 2,
  CHARSET: 3,
  /** The new value is the packet size in decimal; it applies to the packets after this message. */
  PACKET_SIZE: 4,
} as const;

export interface EnvChange {
  /** One of {@link EnvChangeType}, or another number from a newer server: ignore those. */
  readonly kind: number;
  readonly newValue: string;
  /** Empty when there was none, as for the packet size at login. */
  readonly oldValue: string;
}

export interface EnvChangeToken {
  readonly type: 'ENVCHANGE';
  /** ASE sends one per token, but the token may carry several. */
  readonly changes: readonly EnvChange[];
}

/** Entries of `u8 type`, `u8` length + new value, `u8` length + old value, to the end of the token. */
export function decodeEnvChange(reader: ByteReader, ctx: ParseContext): EnvChangeToken {
  const changes: EnvChange[] = [];
  while (reader.available() > 0) {
    const kind = reader.u8();
    const newValue = readText8(reader, ctx);
    const oldValue = readText8(reader, ctx);
    changes.push({ kind, newValue, oldValue });
  }
  return { type: 'ENVCHANGE', changes };
}
