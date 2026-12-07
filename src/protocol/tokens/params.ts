// TDS_PARAMS (0xD7): parameter values, as the last PARAMFMT or PARAMFMT2
// describes them (docs/protocol/03 §1.4). The token has no length, so it
// can only be read value by value. It may repeat after one format.

import { AseError } from '../../errors.ts';
import { readValue, skipValue, type Value } from '../../types/values.ts';
import type { ByteOrder } from '../bytes/byte-reader.ts';
import { TokenCode } from './index.ts';
import { encodeParamFormat, type ParamFormat } from './paramfmt.ts';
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

/** A parameter of a request: its format, and its value as PARAMS carries it (src/types/param-encoder.ts). */
export interface RequestParam {
  readonly format: ParamFormat;
  readonly data: Uint8Array;
}

/** How a request's parameter tokens are written. */
export interface ParamTokensOptions {
  readonly byteOrder: ByteOrder;
  /** Encodes the parameter names in the session charset. */
  readonly encodeText: (text: string) => Uint8Array;
  /** The server granted WIDETABLE, so PARAMFMT2 may describe parameters PARAMFMT can't. */
  readonly allowWide: boolean;
}

/**
 * The PARAMS token for values already encoded in their format's layout
 * (`EncodedParam.data`, src/types/param-encoder.ts), in the format's
 * order: the token byte, then the values back to back. It has no length.
 */
export function encodeParamsToken(values: readonly Uint8Array[]): Buffer {
  return Buffer.concat([Uint8Array.of(TokenCode.PARAMS), ...values]);
}

/**
 * A request's parameter tokens (03 §2.2, §3.2, §4.1): PARAMFMT (or
 * PARAMFMT2, see {@link encodeParamFormat}), then one PARAMS with every
 * value. Returned as parts, for the caller to concatenate with the
 * message's other tokens in one go: PARAMS has no length to fill in, so
 * no intermediate buffer of the values is needed. `format` is the
 * PARAMFMT when it's already made, or `null` to leave it out (a prepared
 * statement's suppressed format). Throws `EPARAM` for a format the server
 * can't be sent.
 */
export function encodeParamTokens(
  params: readonly RequestParam[],
  { byteOrder, encodeText, allowWide }: ParamTokensOptions,
  format?: Uint8Array | null,
): Uint8Array[] {
  const parts: Uint8Array[] = [];
  if (format !== null) {
    parts.push(
      format ??
        encodeParamFormat(
          params.map((param) => param.format),
          byteOrder,
          encodeText,
          allowWide,
        ),
    );
  }
  parts.push(Uint8Array.of(TokenCode.PARAMS));
  for (const param of params) parts.push(param.data);
  return parts;
}
