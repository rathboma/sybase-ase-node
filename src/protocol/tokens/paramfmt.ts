// TDS_PARAMFMT (0xEC) and TDS_PARAMFMT2 (0x20): the format of the PARAMS
// tokens after them (docs/protocol/03 §1.4, §3.2). The server
// sends them for the login's key exchange (01 §7.2), for output parameters
// (03 §3.3) and for extended error data (03 §6.1).

import { readTypeInfo, type TypeInfo } from '../../types/datatypes.ts';
import type { ByteReader } from '../bytes/byte-reader.ts';
import { readText8 } from './text.ts';
import type { ParseContext, TokenDecoder } from './token-stream-parser.ts';

/** Parameter status bits (FS p.286, 03 §3.2). */
export const ParamStatus = {
  /** An output parameter. */
  RETURN: 0x01,
  /** A status byte precedes each value (02 §2.5). */
  COLUMN_STATUS: 0x08,
  NULL_ALLOWED: 0x20,
} as const;

export interface ParamFormat extends TypeInfo {
  /** `@name`, or empty for a positional parameter. */
  readonly name: string;
  /** {@link ParamStatus} bits. */
  readonly status: number;
  /** The SQL type behind the datatype (02 §2.3): decode by `dataType`, use this as a hint. */
  readonly userType: number;
  /** Always empty on ASE 16. */
  readonly locale: string;
}

export interface ParamFormatToken {
  readonly type: 'PARAMFMT' | 'PARAMFMT2';
  readonly params: readonly ParamFormat[];
}

/**
 * `u16` count, then per parameter: `u8` length + name, status (`u8` in
 * PARAMFMT, `u32` in PARAMFMT2), `i32 usertype`, `u8 datatype`, the type
 * information (02 §2.1), `u8` length + locale. Sets the context's
 * parameter format.
 */
function decoder(type: ParamFormatToken['type']): TokenDecoder<ParamFormatToken> {
  const readStatus = type === 'PARAMFMT' ? (r: ByteReader) => r.u8() : (r: ByteReader) => r.u32();
  return (reader: ByteReader, ctx: ParseContext) => {
    const count = reader.u16();
    const params: ParamFormat[] = [];
    for (let i = 0; i < count; i++) {
      const name = readText8(reader, ctx);
      const status = readStatus(reader);
      const userType = reader.i32();
      const info = readTypeInfo(reader, reader.u8(), ctx);
      params.push({ name, status, userType, ...info, locale: readText8(reader, ctx) });
    }
    ctx.paramFormat = params;
    return { type, params };
  };
}

export const decodeParamFmt: TokenDecoder<ParamFormatToken> = decoder('PARAMFMT');
export const decodeParamFmt2: TokenDecoder<ParamFormatToken> = decoder('PARAMFMT2');
