// TDS_CONTROL (0xAE): user-defined `controlrow` formats, one per column,
// after every ROWFMT unless the client sets response capability 67
// (`TDS_RES_NO_TDSCONTROL`) (docs/protocol/03 §5.3). Nothing uses them.

import type { ByteReader } from '../bytes/byte-reader.ts';

export interface ControlToken {
  readonly type: 'CONTROL';
  /** One per column of the row format, as sent: usually empty. */
  readonly formats: readonly Buffer[];
}

/** `u8` length + format, per column, to the end of the token. */
export function decodeControl(reader: ByteReader): ControlToken {
  const formats: Buffer[] = [];
  while (reader.available() > 0) formats.push(reader.bytes(reader.u8()));
  return { type: 'CONTROL', formats };
}
