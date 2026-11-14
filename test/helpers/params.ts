// A language command with parameters (docs/protocol/03 §2.2) taken apart:
// the LANGUAGE token's status and text, then the PARAMFMT (or PARAMFMT2)
// and PARAMS tokens, as bytes and as the driver's decoders read them.

import type { ByteOrder } from '../../src/protocol/bytes/byte-reader.ts';
import { TokenCode } from '../../src/protocol/tokens/index.ts';
import type { ParamFormat, ParamFormatToken } from '../../src/protocol/tokens/paramfmt.ts';
import type { ParamsToken } from '../../src/protocol/tokens/params.ts';
import type { Value } from '../../src/types/values.ts';
import { parseMessage } from './tokens.ts';

export interface ParamRequestParts {
  /** The LANGUAGE status: 0x01 when parameters follow. */
  readonly status: number;
  /** The SQL text, as sent. */
  readonly text: Buffer;
  /** The LANGUAGE token, whole. */
  readonly languageBytes: Buffer;
  /** The PARAMFMT or PARAMFMT2 token, whole; empty without parameters. */
  readonly formatBytes: Buffer;
  /** The PARAMS token, whole; empty without parameters. */
  readonly valuesBytes: Buffer;
  readonly formatType: 'PARAMFMT' | 'PARAMFMT2' | undefined;
  readonly formats: readonly ParamFormat[];
  readonly values: readonly Value[];
}

/** Splits a LANGUAGE message (status 0x01 or 0) into its tokens. Throws on anything else. */
export function splitParamRequest(payload: Buffer, order: ByteOrder): ParamRequestParts {
  const u32 = (at: number) =>
    order === 'le' ? payload.readUInt32LE(at) : payload.readUInt32BE(at);
  const u16 = (at: number) =>
    order === 'le' ? payload.readUInt16LE(at) : payload.readUInt16BE(at);
  if (payload[0] !== TokenCode.LANGUAGE) throw new Error(`not a LANGUAGE request: ${payload[0]}`);
  const formatAt = 5 + u32(1);
  const status = payload[5] as number;
  const languageBytes = payload.subarray(0, formatAt);
  const text = payload.subarray(6, formatAt);
  if (formatAt === payload.length) {
    return {
      status,
      text,
      languageBytes,
      formatBytes: payload.subarray(formatAt),
      valuesBytes: payload.subarray(formatAt),
      formatType: undefined,
      formats: [],
      values: [],
    };
  }
  const code = payload[formatAt];
  let valuesAt: number;
  if (code === TokenCode.PARAMFMT) valuesAt = formatAt + 3 + u16(formatAt + 1);
  else if (code === TokenCode.PARAMFMT2) valuesAt = formatAt + 5 + u32(formatAt + 1);
  else throw new Error(`no PARAMFMT after the LANGUAGE token: ${code}`);
  const formatBytes = payload.subarray(formatAt, valuesAt);
  const valuesBytes = payload.subarray(valuesAt);
  const [format, params, ...rest] = parseMessage([formatBytes, valuesBytes], order) as [
    ParamFormatToken,
    ParamsToken,
  ];
  if (params?.type !== 'PARAMS' || rest.length > 0) {
    throw new Error('expected one PARAMS token after the format');
  }
  return {
    status,
    text,
    languageBytes,
    formatBytes,
    valuesBytes,
    formatType: format.type,
    formats: format.params,
    values: params.values,
  };
}
