// A language command with parameters (docs/protocol/03 §2.2) or a
// procedure call (§3.1) taken apart: the LANGUAGE token's status and text,
// or the DBRPC token's name and options, then the PARAMFMT (or PARAMFMT2)
// and PARAMS tokens, as bytes and as the driver's decoders read them.

import { type ByteOrder, ByteReader } from '../../src/protocol/bytes/byte-reader.ts';
import { TokenCode } from '../../src/protocol/tokens/index.ts';
import type { ParamFormat, ParamFormatToken } from '../../src/protocol/tokens/paramfmt.ts';
import type { ParamsToken } from '../../src/protocol/tokens/params.ts';
import { createParseContext } from '../../src/protocol/tokens/token-stream-parser.ts';
import { readValue, type Value } from '../../src/types/values.ts';
import { parseMessage } from './tokens.ts';

export interface ParamRequestParts extends ParamParts {
  /** The LANGUAGE status: 0x01 when parameters follow. */
  readonly status: number;
  /** The SQL text, as sent. */
  readonly text: Buffer;
  /** The LANGUAGE token, whole. */
  readonly languageBytes: Buffer;
}

/** Splits a LANGUAGE message (status 0x01 or 0) into its tokens. Throws on anything else. */
export function splitParamRequest(payload: Buffer, order: ByteOrder): ParamRequestParts {
  const u32 = (at: number) =>
    order === 'le' ? payload.readUInt32LE(at) : payload.readUInt32BE(at);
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
  return { status, text, languageBytes, ...splitParams(payload, formatAt, order) };
}

export interface ParamParts {
  /** The PARAMFMT or PARAMFMT2 token, whole; empty without parameters. */
  readonly formatBytes: Buffer;
  /** The PARAMS token, whole; empty without parameters. */
  readonly valuesBytes: Buffer;
  readonly formatType: 'PARAMFMT' | 'PARAMFMT2' | undefined;
  readonly formats: readonly ParamFormat[];
  readonly values: readonly Value[];
}

/** The PARAMFMT (or PARAMFMT2) and PARAMS tokens from `formatAt` to the end of `payload`. */
function splitParams(payload: Buffer, formatAt: number, order: ByteOrder): ParamParts {
  const u32 = (at: number) =>
    order === 'le' ? payload.readUInt32LE(at) : payload.readUInt32BE(at);
  const u16 = (at: number) =>
    order === 'le' ? payload.readUInt16LE(at) : payload.readUInt16BE(at);
  const code = payload[formatAt];
  let valuesAt: number;
  if (code === TokenCode.PARAMFMT) valuesAt = formatAt + 3 + u16(formatAt + 1);
  else if (code === TokenCode.PARAMFMT2) valuesAt = formatAt + 5 + u32(formatAt + 1);
  else throw new Error(`no PARAMFMT after the request token: ${code}`);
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
    formatBytes,
    valuesBytes,
    formatType: format.type,
    formats: format.params,
    values: params.values,
  };
}

export interface RpcRequestParts extends ParamParts {
  /** DBRPC2 rather than DBRPC. */
  readonly wide: boolean;
  /** The procedure name, as sent. */
  readonly name: Buffer;
  readonly options: number;
  /** The DBRPC or DBRPC2 token, whole. */
  readonly rpcBytes: Buffer;
}

/** Splits a DBRPC or DBRPC2 message into its tokens. Throws on anything else. */
export function splitRpcRequest(payload: Buffer, order: ByteOrder): RpcRequestParts {
  const u16 = (at: number) =>
    order === 'le' ? payload.readUInt16LE(at) : payload.readUInt16BE(at);
  const code = payload[0];
  if (code !== TokenCode.DBRPC && code !== TokenCode.DBRPC2) {
    throw new Error(`not a DBRPC request: ${code}`);
  }
  const wide = code === TokenCode.DBRPC2;
  const formatAt = 3 + u16(1);
  const nameAt = wide ? 5 : 4;
  const nameLength = wide ? u16(3) : (payload[3] as number);
  const name = payload.subarray(nameAt, nameAt + nameLength);
  const options = u16(nameAt + nameLength);
  if (nameAt + nameLength + 2 !== formatAt) throw new Error('the DBRPC length is off');
  const rpcBytes = payload.subarray(0, formatAt);
  const empty = payload.subarray(formatAt);
  const params: ParamParts =
    formatAt === payload.length
      ? { formatBytes: empty, valuesBytes: empty, formatType: undefined, formats: [], values: [] }
      : splitParams(payload, formatAt, order);
  return { wide, name, options, rpcBytes, ...params };
}

/** Each value's bytes in PARAMS (length prefix included), as the format says, for re-encoding. */
export function valueSlices({ formats, valuesBytes }: ParamParts, order: ByteOrder): Buffer[] {
  const reader = new ByteReader(order);
  reader.push(valuesBytes.subarray(1));
  return formats.map((format) => {
    const before = reader.available();
    readValue(reader, format, createParseContext(order));
    const start = valuesBytes.length - before;
    return valuesBytes.subarray(start, start + before - reader.available());
  });
}

export interface DynamicRequestParts {
  /** DYNAMIC2 rather than DYNAMIC. */
  readonly wide: boolean;
  readonly operation: number;
  readonly status: number;
  readonly id: string;
  /** The statement text, as sent; empty for EXEC and DEALLOC. */
  readonly statement: Buffer;
  /** The DYNAMIC or DYNAMIC2 token, whole. */
  readonly dynamicBytes: Buffer;
  /** The PARAMFMT (or PARAMFMT2) token, whole; empty when there is none (no arguments, or suppressed). */
  readonly formatBytes: Buffer;
  /** The PARAMS token, whole; empty without arguments. */
  readonly valuesBytes: Buffer;
  /** As the format says; empty when the format was suppressed. */
  readonly formats: readonly ParamFormat[];
  readonly values: readonly Value[];
}

/** Splits a DYNAMIC or DYNAMIC2 message into its tokens; `undefined` for any other message. */
export function splitDynamicRequest(
  payload: Buffer,
  order: ByteOrder,
): DynamicRequestParts | undefined {
  const u32 = (at: number) =>
    order === 'le' ? payload.readUInt32LE(at) : payload.readUInt32BE(at);
  const u16 = (at: number) =>
    order === 'le' ? payload.readUInt16LE(at) : payload.readUInt16BE(at);
  const code = payload[0];
  if (code !== TokenCode.DYNAMIC && code !== TokenCode.DYNAMIC2) return undefined;
  const wide = code === TokenCode.DYNAMIC2;
  const bodyAt = wide ? 5 : 3;
  const end = bodyAt + (wide ? u32(1) : u16(1));
  const operation = payload[bodyAt] as number;
  const status = payload[bodyAt + 1] as number;
  const idLength = payload[bodyAt + 2] as number;
  const id = payload.subarray(bodyAt + 3, bodyAt + 3 + idLength).toString('latin1');
  const lengthAt = bodyAt + 3 + idLength;
  const statementLength = wide ? u32(lengthAt) : u16(lengthAt);
  const statementAt = lengthAt + (wide ? 4 : 2);
  const statement = payload.subarray(statementAt, statementAt + statementLength);
  if (statementAt + statementLength !== end) throw new Error('the DYNAMIC length is off');
  const dynamicBytes = payload.subarray(0, end);
  const rest = payload.subarray(end);
  if (rest.length === 0) {
    return {
      wide,
      operation,
      status,
      id,
      statement,
      dynamicBytes,
      formatBytes: rest,
      valuesBytes: rest,
      formats: [],
      values: [],
    };
  }
  if (rest[0] === TokenCode.PARAMS) {
    return {
      wide,
      operation,
      status,
      id,
      statement,
      dynamicBytes,
      formatBytes: rest.subarray(0, 0),
      valuesBytes: rest,
      formats: [],
      values: [],
    };
  }
  const params = splitParams(payload, end, order);
  return { wide, operation, status, id, statement, dynamicBytes, ...params };
}

export interface BatchRequestParts {
  /** The LANGUAGE status: 0x05 for batched parameters. */
  readonly status: number;
  /** The SQL text, as sent. */
  readonly text: Buffer;
  readonly formatType: 'PARAMFMT' | 'PARAMFMT2';
  readonly formats: readonly ParamFormat[];
  /** Each PARAMS token's values, as the one format reads them. */
  readonly rows: readonly (readonly Value[])[];
}

/**
 * Splits a batched LANGUAGE message (03 §2.1): LANGUAGE, one PARAMFMT,
 * then PARAMS tokens, each read by that format, as the server reads them.
 * Throws when the message holds anything else, or a PARAMS doesn't end
 * where the next one starts.
 */
export function splitBatchRequest(payload: Buffer, order: ByteOrder): BatchRequestParts {
  const u32 = (at: number) =>
    order === 'le' ? payload.readUInt32LE(at) : payload.readUInt32BE(at);
  if (payload[0] !== TokenCode.LANGUAGE) throw new Error(`not a LANGUAGE request: ${payload[0]}`);
  const formatAt = 5 + u32(1);
  const tokens = parseMessage([payload.subarray(formatAt)], order);
  const [format, ...params] = tokens as [ParamFormatToken, ...ParamsToken[]];
  if (format?.type !== 'PARAMFMT' && format?.type !== 'PARAMFMT2') {
    throw new Error('no PARAMFMT after the LANGUAGE token');
  }
  if (params.some((token) => token.type !== 'PARAMS')) throw new Error('not only PARAMS rows');
  return {
    status: payload[5] as number,
    text: payload.subarray(6, formatAt),
    formatType: format.type,
    formats: format.params,
    rows: params.map((token) => token.values),
  };
}
