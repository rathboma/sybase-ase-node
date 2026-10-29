// TDS_TABNAME (0xA4) and TDS_COLINFO (0xA5): browse-mode information about
// where each result column comes from, after the row format of a
// `select ... for browse` (docs/protocol/03 §5.3, LIVE L9).

import { readText8 } from './text.ts';
import type { TokenDecoder } from './token-stream-parser.ts';

export interface TabNameToken {
  readonly type: 'TABNAME';
  /** The tables COLINFO numbers from 1, as sent: ASE appends an empty name (LIVE). */
  readonly tables: readonly string[];
}

/** `u8` length + name, to the end of the token. */
export const decodeTabName: TokenDecoder<TabNameToken> = (reader, ctx) => {
  const tables: string[] = [];
  while (reader.available() > 0) tables.push(readText8(reader, ctx));
  return { type: 'TABNAME', tables };
};

/** COLINFO status bits (FS p.105). */
export const ColInfoStatus = {
  /** An expression, not a column of a table. */
  EXPRESSION: 0x04,
  KEY: 0x08,
  HIDDEN: 0x10,
  /** The result column is renamed: the table's column name follows. */
  RENAME: 0x20,
} as const;

export interface ColumnInfo {
  /** The column's 1-based number in the row format. */
  readonly column: number;
  /** The table's 1-based number in the TABNAME before it, or 0 for an expression. */
  readonly table: number;
  /** {@link ColInfoStatus} bits. */
  readonly status: number;
  /** The column's name in its table, when `status` has RENAME. */
  readonly baseName?: string;
}

export interface ColInfoToken {
  readonly type: 'COLINFO';
  readonly columns: readonly ColumnInfo[];
}

/**
 * Per column, to the end of the token: `u8` column number, `u8` table
 * number, `u8` status, and `u8` length + name if the status has RENAME.
 */
export const decodeColInfo: TokenDecoder<ColInfoToken> = (reader, ctx) => {
  const columns: ColumnInfo[] = [];
  while (reader.available() > 0) {
    const column = reader.u8();
    const table = reader.u8();
    const status = reader.u8();
    columns.push(
      (status & ColInfoStatus.RENAME) === 0
        ? { column, table, status }
        : { column, table, status, baseName: readText8(reader, ctx) },
    );
  }
  return { type: 'COLINFO', columns };
};
