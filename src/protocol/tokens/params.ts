// TDS_PARAMS (0xD7): parameter values, as the last PARAMFMT or PARAMFMT2
// describes them (docs/protocol/03 §1.4). The token has no length, so it
// can only be read value by value. It may repeat after one format.

import { AseError } from '../../errors.ts';
import { readValue, skipValue, type Value } from '../../types/values.ts';
import { TokenCode } from './index.ts';
import type { ParamFormat } from './paramfmt.ts';
import { type ParseContext, type TokenDecoder, withFraming } from './token-stream-parser.ts';

export interface ParamsToken {
  readonly type: 'PARAMS';
  /** One per parameter of the format, in its order. */
  readonly values: readonly Value[];
}

function formatsOf(ctx: ParseContext): readonly ParamFormat[] {
  const formats = ctx.paramFormat;
  if (formats === undefined) {
    throw new AseError('EPROTOCOL', 'no PARAMFMT or PARAMFMT2 came before it to describe it');
  }
  return formats;
}

export const decodeParams: TokenDecoder<ParamsToken> = withFraming(
  (reader, ctx): ParamsToken => ({
    type: 'PARAMS',
    values: formatsOf(ctx).map((format) => readValue(reader, format, ctx)),
  }),
  (reader, ctx) => {
    for (const format of formatsOf(ctx)) skipValue(reader, format, ctx);
  },
);

/**
 * The PARAMS token for values already encoded in their format's layout
 * (`EncodedParam.data`, src/types/param-encoder.ts), in the format's
 * order: the token byte, then the values back to back. It has no length.
 *
 * @internal Only the tests build PARAMS tokens this way (#103).
 */
export function encodeParams(values: readonly Uint8Array[]): Buffer {
  return Buffer.concat([Uint8Array.of(TokenCode.PARAMS), ...values]);
}
