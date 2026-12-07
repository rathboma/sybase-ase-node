// TDS_PARAMFMT (0xEC) and TDS_PARAMFMT2 (0x20): the format of the PARAMS
// tokens after them (docs/protocol/03 §1.4, §3.2). The server
// sends them for the login's key exchange (01 §7.2), for output parameters
// (03 §3.3) and for extended error data (03 §6.1); the client for the
// parameters of a request (03 §2.2, §3.2).

import { AseError } from '../../errors.ts';
import { readTypeInfo, type TypeInfo, writeTypeInfo } from '../../types/datatypes.ts';
import type { ByteOrder, ByteReader } from '../bytes/byte-reader.ts';
import { ByteWriter } from '../bytes/byte-writer.ts';
import { TokenCode } from './index.ts';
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

/**
 * Most parameters one request can carry: PARAMFMT and PARAMFMT2 count them
 * in two bytes. ASE 16.0 takes that many in one language command, though
 * slowly: its time grows faster than the count (LIVE, 03 §2.2). Only
 * PARAMFMT2 can describe them all: PARAMFMT's own length is two bytes too,
 * which fits some 4 000 parameters.
 */
export const MAX_PARAMETERS = 65_535;

/** Throws `EPARAM` for more parameters than `what` (a request, a procedure call) can carry. */
export function checkParamCount(count: number, what = 'a request'): void {
  if (count > MAX_PARAMETERS) {
    throw new AseError(
      'EPARAM',
      `${count} parameters is too many: ${what} carries at most ${MAX_PARAMETERS}`,
    );
  }
}

/**
 * The PARAMFMT token for `params`, or PARAMFMT2 when PARAMFMT's `u16`
 * length can't hold them (some 4 000 parameters) and `allowWide` says the
 * server granted WIDETABLE, which PARAMFMT2 needs. The server takes either
 * (03 §2.2; LIVE, 5 000 parameters in a PARAMFMT2), and PARAMFMT is what
 * jConnect and jTDS send. Names and the type information are encoded with
 * `encodeText`, in the session charset. Throws `EPARAM` for more than
 * 65 535 parameters, a name longer than 255 bytes, or a format too long
 * for PARAMFMT when PARAMFMT2 isn't allowed.
 */
export function encodeParamFormat(
  params: readonly ParamFormat[],
  byteOrder: ByteOrder,
  encodeText: (text: string) => Uint8Array,
  allowWide: boolean,
): Buffer {
  checkParamCount(params.length);
  const narrow = encodeFormat('PARAMFMT', params, byteOrder, encodeText);
  if (narrow !== undefined) return narrow;
  if (!allowWide) {
    throw new AseError(
      'EPARAM',
      `the parameters' format is too long for PARAMFMT, and the server didn't grant PARAMFMT2 (WIDETABLE)`,
    );
  }
  return encodeFormat('PARAMFMT2', params, byteOrder, encodeText) as Buffer;
}

/** The token, or `undefined` when its body is too long for its length field. */
function encodeFormat(
  type: ParamFormatToken['type'],
  params: readonly ParamFormat[],
  byteOrder: ByteOrder,
  encodeText: (text: string) => Uint8Array,
): Buffer | undefined {
  const narrow = type === 'PARAMFMT';
  const w = new ByteWriter(byteOrder, 16 + params.length * 16);
  w.u8(narrow ? TokenCode.PARAMFMT : TokenCode.PARAMFMT2);
  const at = w.length;
  if (narrow) w.u16(0);
  else w.u32(0);
  w.u16(params.length);
  for (const param of params) {
    const name = encodeText(param.name);
    if (name.length > 0xff) {
      throw new AseError('EPARAM', `the parameter name ${param.name} is longer than 255 bytes`);
    }
    w.u8(name.length).bytes(name);
    if (narrow) w.u8(param.status);
    else w.u32(param.status);
    w.i32(param.userType).u8(param.dataType);
    writeTypeInfo(w, param, encodeText);
    const locale = encodeText(param.locale);
    w.u8(locale.length).bytes(locale);
  }
  const length = w.length - at - (narrow ? 2 : 4);
  if (narrow) {
    if (length > 0xffff) return undefined;
    w.setU16(at, length);
  } else {
    w.setU32(at, length);
  }
  return w.toBuffer();
}
