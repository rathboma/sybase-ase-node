// TDS_ERROR (0xAA) and TDS_INFO (0xAB): the TDS 4.x message tokens
// (docs/protocol/03 §6.2). ASE sends them instead of EED only to a client
// that sets the `TDS_RES_NOEED` response capability, as jTDS does; we never
// do, but jTDS's captures are full of them.

import type { ByteReader } from '../bytes/byte-reader.ts';
import { withoutNewline } from './eed.ts';
import { readText8, readText16 } from './text.ts';
import type { ParseContext, TokenDecoder } from './token-stream-parser.ts';

export interface ErrorInfoToken {
  readonly type: 'ERROR' | 'INFO';
  readonly number: number;
  readonly state: number;
  /** The message class. Informational messages come as INFO with class 0, not 10 (03 §6.2). */
  readonly severity: number;
  /** The text, without the trailing newline ASE often adds. */
  readonly message: string;
  readonly server: string;
  readonly procedure: string;
  readonly line: number;
}

/** EED's layout without SQLSTATE, status and transtate (03 §6.2). */
function decoder(type: ErrorInfoToken['type']): TokenDecoder<ErrorInfoToken> {
  return (reader: ByteReader, ctx: ParseContext) => {
    const number = reader.u32();
    const state = reader.u8();
    const severity = reader.u8();
    const message = withoutNewline(readText16(reader, ctx));
    const server = readText8(reader, ctx);
    const procedure = readText8(reader, ctx);
    const line = reader.u16();
    return { type, number, state, severity, message, server, procedure, line };
  };
}

export const decodeError: TokenDecoder<ErrorInfoToken> = decoder('ERROR');
export const decodeInfo: TokenDecoder<ErrorInfoToken> = decoder('INFO');
