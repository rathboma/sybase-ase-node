// TDS_EED (0xE5): an error, warning or informational message, `print`
// included (docs/protocol/03 §6.1, §6.3).

import type { ByteReader } from '../bytes/byte-reader.ts';
import { readText8, readText16 } from './text.ts';
import type { ParseContext } from './token-stream-parser.ts';

/** EED status bits (03 §6.1). */
export const EedStatus = {
  /**
   * Extended error data follow as PARAMFMT + PARAMS, up to the next DONE.
   * They belong to this message: they are not output parameters.
   */
  FOLLOWS: 0x01,
  /** Private to the client library (cluster redirects): not for the application. */
  INFO: 0x02,
} as const;

export interface EedToken {
  readonly type: 'EED';
  readonly number: number;
  readonly state: number;
  /** The message class: above 10 is an error, 10 and below informational (03 §6.3). */
  readonly severity: number;
  /** Five characters such as `42000`; empty for `print` and `raiserror`, `ZZZZZ` for none. */
  readonly sqlState: string;
  /** {@link EedStatus} bits. */
  readonly status: number;
  /**
   * The raw `@@transtate`: 0 in a transaction, 1 none or committed, 2
   * statement aborted, 3 transaction aborted. Not DONE's encoding (03 §6.1).
   */
  readonly tranState: number;
  /** The text, without the trailing newline ASE often adds. */
  readonly message: string;
  /** The server's name, `DB_TEST` for the test server. */
  readonly server: string;
  /** The procedure the message came from, or empty. */
  readonly procedure: string;
  /** 1-based line in the batch or procedure; 0 when it doesn't apply, and 65535 seen for unknown. */
  readonly line: number;
}

/**
 * `u32 number`, `u8 state`, `u8 class`, `u8` length + SQLSTATE, `u8 status`,
 * `u16 transtate`, `u16` length + message, `u8` length + server, `u8`
 * length + procedure, `u16 line`.
 */
export function decodeEed(reader: ByteReader, ctx: ParseContext): EedToken {
  const number = reader.u32();
  const state = reader.u8();
  const severity = reader.u8();
  const sqlState = readText8(reader, ctx);
  const status = reader.u8();
  const tranState = reader.u16();
  const message = withoutNewline(readText16(reader, ctx));
  const server = readText8(reader, ctx);
  const procedure = readText8(reader, ctx);
  const line = reader.u16();
  return {
    type: 'EED',
    number,
    state,
    severity,
    sqlState,
    status,
    tranState,
    message,
    server,
    procedure,
    line,
  };
}

/** Drops one trailing `\n`, which ASE appends to most messages (03 §6.1). */
export function withoutNewline(message: string): string {
  return message.endsWith('\n') ? message.slice(0, -1) : message;
}
