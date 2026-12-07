// TDS_ROW (0xD1) and TDS_KEY (0xCA): one value per column of the last
// ROWFMT or ROWFMT2 (docs/protocol/03 §1.4, §5.2, §11.3). Neither has a
// length, so they can only be read value by value. Hidden columns are in
// the values too: the session drops them.

import { AseError } from '../../errors.ts';
import { readValue, skipValue, type Value } from '../../types/values.ts';
import type { ByteReader } from '../bytes/byte-reader.ts';
import type { ColumnFormat } from './rowfmt.ts';
import { type ParseContext, type TokenDecoder, withFraming } from './token-stream-parser.ts';

export interface RowToken {
  readonly type: 'ROW' | 'KEY';
  /** One per column of the row format, hidden ones included, in its order. */
  readonly values: readonly Value[];
}

function columnsOf(ctx: ParseContext): readonly ColumnFormat[] {
  const columns = ctx.rowFormat;
  if (columns === undefined) {
    throw new AseError('EPROTOCOL', 'no ROWFMT or ROWFMT2 came before it to describe it');
  }
  return columns;
}

/** Steps over a ROW or KEY without decoding it. */
function frameRow(reader: ByteReader, ctx: ParseContext): void {
  for (const column of columnsOf(ctx)) skipValue(reader, column, ctx);
}

function decoder(type: RowToken['type']): TokenDecoder<RowToken> {
  return withFraming((reader: ByteReader, ctx: ParseContext): RowToken => {
    const columns = columnsOf(ctx);
    const values = new Array<Value>(columns.length);
    for (let i = 0; i < columns.length; i++) {
      values[i] = readValue(reader, columns[i] as ColumnFormat, ctx);
    }
    return { type, values };
  }, frameRow);
}

export const decodeRow: TokenDecoder<RowToken> = decoder('ROW');
export const decodeKey: TokenDecoder<RowToken> = decoder('KEY');
