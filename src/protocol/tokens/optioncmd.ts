// TDS_OPTIONCMD (0xA6): session options without SQL (docs/protocol/03
// §7.2). The driver only asks for one (LIST) and reads the answer (INFO):
// a round trip the server answers without parsing or running anything,
// whatever the session's SQL state is (`set noexec on`, chained mode),
// which is what `ping()` wants.

import type { ByteReader } from '../bytes/byte-reader.ts';

/** OPTIONCMD commands (03 §7.2). */
export const OptionCommand = {
  SET: 1,
  DEFAULT: 2,
  /** The client asks for an option's value. */
  LIST: 3,
  /** The server's answer to a LIST. */
  INFO: 4,
} as const;

/** The option the driver lists, by the spec's number (03 §7.2): `set statistics time`, a boolean. */
export const SessionOption = {
  STAT_TIME: 3,
} as const;

export interface OptionCmdToken {
  readonly type: 'OPTIONCMD';
  /** One of {@link OptionCommand}. */
  readonly command: number;
  /** The option's number. */
  readonly option: number;
  /** Its value as sent: a byte for a boolean, 4 bytes in the session byte order for an integer. */
  readonly arg: Buffer;
}

/** `u8 command`, `u8 option`, `u8` length + argument. */
export function decodeOptionCmd(reader: ByteReader): OptionCmdToken {
  const command = reader.u8();
  const option = reader.u8();
  const arg = reader.bytes(reader.u8());
  return { type: 'OPTIONCMD', command, option, arg };
}
