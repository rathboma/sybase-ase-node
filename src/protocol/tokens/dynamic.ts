// TDS_DYNAMIC (0xE7) and TDS_DYNAMIC2 (0x62) as the server sends them:
// the acknowledgement of a dynamic request, first in its response
// (docs/protocol/03 §4.1-4.2).

import type { ByteReader } from '../bytes/byte-reader.ts';
import type { ParseContext } from './token-stream-parser.ts';

export interface DynamicToken {
  readonly type: 'DYNAMIC' | 'DYNAMIC2';
  /** `TDS_DYN_ACK` (0x20) in every answer ASE sends, whatever was asked (LIVE). */
  readonly operation: number;
  /**
   * ASE sets `TDS_DYNAMIC_SUPPRESS_PARAMFMT` (0x08) in the ACK of a prepare
   * and an execute when the client asked for request capability 104 (LIVE).
   */
  readonly status: number;
  /** The statement id, in the session charset. */
  readonly id: string;
  /** The statement text, where the token carries one: ASE's ACK carries none (empty). */
  readonly statement: string;
}

function decoder(type: DynamicToken['type']) {
  return (reader: ByteReader, ctx: ParseContext): DynamicToken => {
    const operation = reader.u8();
    const status = reader.u8();
    const id = ctx.decodeText(reader.bytes(reader.u8()));
    // ASE's ACK ends after the id, without the statement's length (LIVE L5).
    let statement = '';
    if (reader.available() > 0) {
      const length = type === 'DYNAMIC' ? reader.u16() : reader.u32();
      statement = ctx.decodeText(reader.bytes(length));
    }
    return { type, operation, status, id, statement };
  };
}

/** `u8 type`, `u8 status`, `u8` id length + id, then, if present, the statement after its `u16` length. */
export const decodeDynamic: (reader: ByteReader, ctx: ParseContext) => DynamicToken =
  decoder('DYNAMIC');
/** As {@link decodeDynamic}, the statement length a `u32`. */
export const decodeDynamic2: (reader: ByteReader, ctx: ParseContext) => DynamicToken =
  decoder('DYNAMIC2');
