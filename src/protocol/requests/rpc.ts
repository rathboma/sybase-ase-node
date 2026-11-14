// TDS_DBRPC (0xE6) and TDS_DBRPC2 (0xE8): a stored procedure call by name,
// with its parameters as PARAMFMT (or PARAMFMT2) and PARAMS
// (docs/protocol/03 §3.1-3.2). Sent as a NORMAL (0x0F) message.

import { AseError } from '../../errors.ts';
import type { ByteOrder } from '../bytes/byte-reader.ts';
import { ByteWriter } from '../bytes/byte-writer.ts';
import { TokenCode } from '../tokens/index.ts';
import { encodeParamFormat } from '../tokens/paramfmt.ts';
import type { LanguageParamsOptions, RequestParam } from './language.ts';

/** DBRPC options (03 §3.1). */
export const RpcOptions = {
  /** Recompile the procedure before running it (`exec ... with recompile`). */
  RECOMPILE: 0x0001,
  /** PARAMFMT (or PARAMFMT2) and PARAMS follow in the same message. */
  PARAMS: 0x0002,
} as const;

/** The longest name DBRPC carries: a `u8` length. Longer ones need DBRPC2. */
export const DBRPC_MAX_NAME = 0xff;

/** The longest name DBRPC2 carries: its `u16` token length counts the name length and the options too. */
export const DBRPC2_MAX_NAME: number = 0xffff - 4;

/**
 * The DBRPC token: `e6`, a u16 length counting what follows it, the name
 * after its `u8` length, then the u16 options; or, with `wide`, DBRPC2:
 * `e8`, the same with a `u16` name length. The name is already encoded in
 * the session charset. Throws `EPARAM` for a name too long for the token.
 */
export function encodeDbRpc(
  name: Uint8Array,
  byteOrder: ByteOrder = 'le',
  options = 0,
  wide = false,
): Buffer {
  const most = wide ? DBRPC2_MAX_NAME : DBRPC_MAX_NAME;
  if (name.length > most) {
    throw new AseError(
      'EPARAM',
      `the procedure name is ${name.length} bytes: ${wide ? 'DBRPC2' : 'DBRPC'} carries at most ${most}`,
    );
  }
  const w = new ByteWriter(byteOrder, 7 + name.length);
  if (wide) {
    w.u8(TokenCode.DBRPC2)
      .u16(4 + name.length)
      .u16(name.length);
  } else {
    w.u8(TokenCode.DBRPC)
      .u16(3 + name.length)
      .u8(name.length);
  }
  return w.bytes(name).u16(options).toBuffer();
}

export interface RpcOptionsInput extends LanguageParamsOptions {
  /** The server granted DBRPC2 (request capability 87), which a name over 255 bytes needs. */
  readonly allowDbRpc2: boolean;
  /** Recompile the procedure before running it. */
  readonly recompile?: boolean | undefined;
}

/**
 * A procedure call (03 §3.1-3.2), the whole message: DBRPC, or DBRPC2 for
 * a name longer than 255 bytes when the server granted it (FS p.195 advises
 * DBRPC otherwise: gateways may not know DBRPC2); then, with parameters,
 * PARAMFMT (or PARAMFMT2, see {@link encodeParamFormat}) and one PARAMS
 * with every value. A parameter is named (`@a`) or positional (empty
 * name), and flagged `TDS_PARAM_RETURN` for an output. Throws `EPARAM`
 * for a name or a format the server can't be sent.
 */
export function encodeRpc(
  name: Uint8Array,
  params: readonly RequestParam[],
  { byteOrder, encodeText, allowWide, allowDbRpc2, recompile }: RpcOptionsInput,
): Buffer {
  if (name.length > DBRPC_MAX_NAME && !allowDbRpc2) {
    throw new AseError(
      'EPARAM',
      `the procedure name is ${name.length} bytes: over ${DBRPC_MAX_NAME} needs DBRPC2, which the server didn't grant (request capability 87)`,
    );
  }
  const options =
    (recompile ? RpcOptions.RECOMPILE : 0) | (params.length > 0 ? RpcOptions.PARAMS : 0);
  const rpc = encodeDbRpc(name, byteOrder, options, name.length > DBRPC_MAX_NAME);
  if (params.length === 0) return rpc;
  const format = encodeParamFormat(
    params.map((param) => param.format),
    byteOrder,
    encodeText,
    allowWide,
  );
  return Buffer.concat([
    rpc,
    format,
    Uint8Array.of(TokenCode.PARAMS),
    ...params.map((param) => param.data),
  ]);
}
