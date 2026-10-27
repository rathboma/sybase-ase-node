// TDS_ORDERBY (0xA9) and TDS_ORDERBY2 (0x22): which columns of the result
// set the rows are sorted by, after the row format of any `order by`
// (docs/protocol/03 §5.3). ASE 16 sends ORDERBY even for wide tables.

import type { TokenDecoder } from './token-stream-parser.ts';

export interface OrderByToken {
  readonly type: 'ORDERBY' | 'ORDERBY2';
  /** 1-based column numbers in the row format, most significant first. */
  readonly columns: readonly number[];
}

/** A `u8` column number per byte: the token's length prefix is the column count. */
export const decodeOrderBy: TokenDecoder<OrderByToken> = (reader) => {
  const columns: number[] = [];
  while (reader.available() > 0) columns.push(reader.u8());
  return { type: 'ORDERBY', columns };
};

/** `u16` count, then a `u16` column number each. */
export const decodeOrderBy2: TokenDecoder<OrderByToken> = (reader) => {
  const count = reader.u16();
  const columns: number[] = [];
  for (let i = 0; i < count; i++) columns.push(reader.u16());
  return { type: 'ORDERBY2', columns };
};
