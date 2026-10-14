// TDS_RETURNSTATUS (0x79): a procedure's `return` value, after its last
// statement and before its output parameters (docs/protocol/03 §3.3).

import type { ByteReader } from '../bytes/byte-reader.ts';

export interface ReturnStatusToken {
  readonly type: 'RETURNSTATUS';
  /** 0 when the procedure has no `return`; -6 when it wasn't found. */
  readonly value: number;
}

/** `i32 value`. */
export function decodeReturnStatus(reader: ByteReader): ReturnStatusToken {
  return { type: 'RETURNSTATUS', value: reader.i32() };
}
