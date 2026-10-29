// TDS_ROWFMT (0xEE) and TDS_ROWFMT2 (0x61): the columns of a result set,
// which describe the ROW tokens after them (docs/protocol/03 §1.4, §5.1).
// ASE sends ROWFMT2 when the client asks for wide tables (we do, D14) and
// ROWFMT otherwise. Both start a new result set.

import { readTypeInfo } from '../../types/datatypes.ts';
import type { ValueFormat } from '../../types/values.ts';
import type { ByteReader } from '../bytes/byte-reader.ts';
import { readText8 } from './text.ts';
import type { ParseContext, TokenDecoder } from './token-stream-parser.ts';

/** Column status bits, the same in ROWFMT and ROWFMT2 (FS p.306/311, 03 §5.1). */
export const ColumnStatus = {
  /** Sent in the rows but not asked for: browse-mode and cursor key columns. */
  HIDDEN: 0x01,
  KEY: 0x02,
  /** A `timestamp` column used for optimistic concurrency in browse mode. */
  VERSION: 0x04,
  /** A status byte precedes each value (02 §2.5). */
  COLUMN_STATUS: 0x08,
  /** Set by ASE 16 on ordinary result columns: not a reliable hint (03 §5.1). */
  UPDATABLE: 0x10,
  NULL_ALLOWED: 0x20,
  IDENTITY: 0x40,
  PADCHAR: 0x80,
} as const;

export interface ColumnFormat extends ValueFormat {
  /**
   * ROWFMT2: the alias, empty if there is none. ROWFMT: its one name, the
   * alias or else the column name (FS p.312).
   */
  readonly label: string;
  /** ROWFMT2 only: the database of a real column, else empty. */
  readonly catalog?: string;
  /** ROWFMT2 only: the owner of a real column's table, else empty. */
  readonly schema?: string;
  /** ROWFMT2 only: a real column's table, else empty. */
  readonly table?: string;
  /**
   * ROWFMT2 only: the underlying column, the alias for an aliased
   * expression, or empty for an unnamed one (03 §5.1, LIVE L14).
   */
  readonly column?: string;
  /** {@link ColumnStatus} bits. */
  readonly status: number;
  /** The SQL type behind the datatype (02 §2.3): decode by `dataType`, use this as a hint. */
  readonly userType: number;
  /** Always empty on ASE 16. */
  readonly locale: string;
}

export interface RowFormatToken {
  readonly type: 'ROWFMT' | 'ROWFMT2';
  readonly columns: readonly ColumnFormat[];
}

/** One column's `u32 status`... `locale` tail, the same in both tokens but for the status width. */
function readColumnTail(
  reader: ByteReader,
  ctx: ParseContext,
  status: number,
): Omit<ColumnFormat, 'label'> {
  const userType = reader.i32();
  const info = readTypeInfo(reader, reader.u8(), ctx);
  return { status, userType, ...info, locale: readText8(reader, ctx) };
}

/**
 * `u16` count, then per column: `u8` length + name, `u8` status,
 * `i32 usertype`, `u8 datatype`, the type information (02 §2.1), `u8`
 * length + locale. Sets the context's row format.
 */
export const decodeRowFmt: TokenDecoder<RowFormatToken> = (reader, ctx) => {
  const count = reader.u16();
  const columns: ColumnFormat[] = [];
  for (let i = 0; i < count; i++) {
    const label = readText8(reader, ctx);
    columns.push({ label, ...readColumnTail(reader, ctx, reader.u8()) });
  }
  return setRowFormat(ctx, { type: 'ROWFMT', columns });
};

/**
 * `u16` count, then per column: label, catalog, schema, table and column
 * (each `u8` length + name), `u32` status, then as in ROWFMT. Sets the
 * context's row format.
 */
export const decodeRowFmt2: TokenDecoder<RowFormatToken> = (reader, ctx) => {
  const count = reader.u16();
  const columns: ColumnFormat[] = [];
  for (let i = 0; i < count; i++) {
    const label = readText8(reader, ctx);
    const catalog = readText8(reader, ctx);
    const schema = readText8(reader, ctx);
    const table = readText8(reader, ctx);
    const column = readText8(reader, ctx);
    const tail = readColumnTail(reader, ctx, reader.u32());
    columns.push({ label, catalog, schema, table, column, ...tail });
  }
  return setRowFormat(ctx, { type: 'ROWFMT2', columns });
};

function setRowFormat(ctx: ParseContext, token: RowFormatToken): RowFormatToken {
  ctx.rowFormat = token.columns;
  ctx.altFormats.clear();
  return token;
}
