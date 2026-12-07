// COMPUTE results (docs/protocol/03 §1.4, §5.3, LIVE L9): TDS_ALTNAME
// (0xA7) and TDS_ALTFMT (0xA8) describe each compute clause after the row
// format, and TDS_ALTROW (0xD3) rows go between the ordinary ROWs. Each
// compute clause has an id that its ALTROWs carry. The DONE count includes
// the compute rows.

import { AseError } from '../../errors.ts';
import { readTypeInfo } from '../../types/datatypes.ts';
import { readValue, skipValue, type Value, type ValueFormat } from '../../types/values.ts';
import { readText8 } from './text.ts';
import { type ParseContext, type TokenDecoder, withFraming } from './token-stream-parser.ts';

export interface AltNameToken {
  readonly type: 'ALTNAME';
  /** The compute clause's id. */
  readonly id: number;
  /** One per operator, as sent: ASE sends them empty (LIVE). */
  readonly names: readonly string[];
}

/** `u16` id, then `u8` length + name to the end of the token. */
export const decodeAltName: TokenDecoder<AltNameToken> = (reader, ctx) => {
  const id = reader.u16();
  const names: string[] = [];
  while (reader.available() > 0) names.push(readText8(reader, ctx));
  return { type: 'ALTNAME', id, names };
};

/** Aggregate operators of a compute clause (FS p.77; COUNT_BIG LIVE, not in FS). */
export const AltOperator = {
  COUNT: 0x4b,
  SUM: 0x4d,
  AVG: 0x4f,
  MIN: 0x51,
  MAX: 0x52,
  COUNT_BIG: 0x61,
} as const;

export interface AltColumnFormat extends ValueFormat {
  /** One of {@link AltOperator}. */
  readonly operator: number;
  /** The 1-based number of the row-format column it aggregates. */
  readonly operand: number;
  /** Always empty on ASE 16. */
  readonly locale: string;
}

export interface AltFormat {
  readonly id: number;
  readonly columns: readonly AltColumnFormat[];
  /** The 1-based row-format columns of the clause's `by` list. */
  readonly by: readonly number[];
}

export interface AltFormatToken extends AltFormat {
  readonly type: 'ALTFMT';
}

/**
 * `u16` id, `u8` operator count, then per operator: `u8` operator, `u8`
 * operand column, `i32 usertype`, `u8 datatype`, the type information (02
 * §2.1), `u8` length + locale; then a `u8` count of `by` columns and a `u8`
 * column number each (LIVE). Adds the format to the context's.
 */
export const decodeAltFmt: TokenDecoder<AltFormatToken> = (reader, ctx) => {
  const id = reader.u16();
  const count = reader.u8();
  const columns: AltColumnFormat[] = [];
  for (let i = 0; i < count; i++) {
    const operator = reader.u8();
    const operand = reader.u8();
    const userType = reader.i32();
    const info = readTypeInfo(reader, reader.u8(), ctx);
    const locale = readText8(reader, ctx);
    // No status on the wire: a compute value has no column-status byte.
    columns.push({ operator, operand, status: 0, userType, ...info, locale });
  }
  const by: number[] = [];
  for (let i = reader.u8(); i > 0; i--) by.push(reader.u8());
  const format: AltFormat = { id, columns, by };
  ctx.altFormats.set(id, format);
  return { type: 'ALTFMT', ...format };
};

export interface AltRowToken {
  readonly type: 'ALTROW';
  /** The compute clause's id. */
  readonly id: number;
  /** One per operator of its ALTFMT, in its order. */
  readonly values: readonly Value[];
}

/** `u16` id, then the values its ALTFMT describes. The token has no length. */
function altFormatOf(id: number, ctx: ParseContext): AltFormat {
  const format = ctx.altFormats.get(id);
  if (format === undefined) {
    throw new AseError('EPROTOCOL', `no ALTFMT came before it for compute id ${id}`);
  }
  return format;
}

/** `u16` id, then the values its ALTFMT describes. The token has no length. */
export const decodeAltRow: TokenDecoder<AltRowToken> = withFraming(
  (reader, ctx) => {
    const id = reader.u16();
    const format = altFormatOf(id, ctx);
    return { type: 'ALTROW', id, values: format.columns.map((c) => readValue(reader, c, ctx)) };
  },
  (reader, ctx) => {
    for (const column of altFormatOf(reader.u16(), ctx).columns) skipValue(reader, column, ctx);
  },
);
