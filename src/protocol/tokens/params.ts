// TDS_PARAMS (0xD7): parameter values, as the last PARAMFMT or PARAMFMT2
// describes them (docs/protocol/03 §1.4). The token has no length, so it
// can only be read value by value. It may repeat after one format.

import { AseError } from '../../errors.ts';
import { readValue, type Value } from '../../types/values.ts';
import type { ByteReader } from '../bytes/byte-reader.ts';
import type { ParseContext } from './token-stream-parser.ts';

export interface ParamsToken {
  readonly type: 'PARAMS';
  /** One per parameter of the format, in its order. */
  readonly values: readonly Value[];
}

export function decodeParams(reader: ByteReader, ctx: ParseContext): ParamsToken {
  const formats = ctx.paramFormat;
  if (formats === undefined) {
    throw new AseError('EPROTOCOL', 'no PARAMFMT or PARAMFMT2 came before it to describe it');
  }
  return { type: 'PARAMS', values: formats.map((format) => readValue(reader, format, ctx)) };
}
