// TDS_DYNAMIC (0xE7) and TDS_DYNAMIC2 (0x62): prepared statements
// (docs/protocol/03 §4). Sent as NORMAL (0x0F) messages.
//
// ASE prepares a statement as a temporary procedure, and only when the
// text is `create proc <id> as <sql>`: a bare PREPARE runs the SQL at once
// and prepares nothing, and one with a `?` in it crashed the server task
// (03 §4.3). So the only way to build a PREPARE here is
// {@link encodeDynamicPrepare}, which always writes that prefix itself.

import { AseError } from '../../errors.ts';
import type { ByteOrder } from '../bytes/byte-reader.ts';
import { ByteWriter } from '../bytes/byte-writer.ts';
import { TokenCode } from '../tokens/index.ts';
import { encodeParamFormat } from '../tokens/paramfmt.ts';
import type { LanguageParamsOptions, RequestParam } from './language.ts';

/** The operations of a dynamic request (03 §4.1). */
export const DynamicOperation = {
  PREPARE: 0x01,
  EXEC: 0x02,
  DEALLOC: 0x04,
  /** What ASE answers each of them with. */
  ACK: 0x20,
} as const;

/** DYNAMIC status bits (03 §4.1). */
export const DynamicStatus = {
  /** PARAMFMT (unless suppressed) and PARAMS follow. */
  HAS_ARGS: 0x01,
  /** The PARAMFMT is left out: the server takes the last one sent for this statement (capability 104). */
  SUPPRESS_PARAMFMT: 0x08,
} as const;

/** The longest statement id: a `u8` length. ASE took 200 bytes with LARGEIDENT (03 §4.3). */
export const DYNAMIC_MAX_ID = 0xff;

/** The most statement bytes DYNAMIC's `u16` token length leaves room for (with the longest id). */
const DYNAMIC_MAX_BODY = 0xffff;

/**
 * A statement id `create proc` takes as it is: an ASCII letter, then
 * letters, digits and `_`, at most 255 bytes. Anything else could change
 * the meaning of the text the prefix is part of.
 */
const STATEMENT_ID = /^[A-Za-z][A-Za-z0-9_]{0,254}$/;

/** Throws `EPARAM` for an id that isn't a plain identifier ({@link STATEMENT_ID}). */
export function checkStatementId(id: string): void {
  if (!STATEMENT_ID.test(id)) {
    throw new AseError(
      'EPARAM',
      `the statement id ${JSON.stringify(id)} isn't an ASCII identifier of at most ${DYNAMIC_MAX_ID} characters`,
    );
  }
}

/** The text a PREPARE carries: `create proc <id> as ` then the statement (03 §4.3). */
export function prepareText(id: string, sql: Uint8Array): Buffer {
  checkStatementId(id);
  return Buffer.concat([Buffer.from(`create proc ${id} as `, 'latin1'), sql]);
}

interface DynamicFields {
  readonly operation: number;
  readonly status: number;
  readonly id: string;
  /** Empty for EXEC and DEALLOC, whose StmtLen is still sent, as 0 (03 §4.1). */
  readonly statement: Uint8Array;
}

/**
 * One DYNAMIC token: `e7`, a `u16` length, then type, status, id after its
 * `u8` length and the statement after its `u16` length; or with `wide`,
 * DYNAMIC2: `62` with a `u32` length and a `u32` statement length.
 */
function encodeDynamicToken(
  { operation, status, id, statement }: DynamicFields,
  byteOrder: ByteOrder,
  wide: boolean,
): Buffer {
  checkStatementId(id);
  const idBytes = Buffer.from(id, 'latin1');
  const body = 3 + idBytes.length + (wide ? 4 : 2) + statement.length;
  if (!wide && body > DYNAMIC_MAX_BODY) {
    throw new AseError(
      'EPARAM',
      `the statement is ${statement.length} bytes: DYNAMIC carries at most ${DYNAMIC_MAX_BODY - 5 - idBytes.length}, and the server didn't grant DYNAMIC2 (WIDETABLE)`,
    );
  }
  const w = new ByteWriter(byteOrder, body + 5);
  if (wide) w.u8(TokenCode.DYNAMIC2).u32(body);
  else w.u8(TokenCode.DYNAMIC).u16(body);
  w.u8(operation).u8(status).u8(idBytes.length).bytes(idBytes);
  if (wide) w.u32(statement.length);
  else w.u16(statement.length);
  return w.bytes(statement).toBuffer();
}

/**
 * Prepares `sql` (already in the session charset) as statement `id`: the
 * whole message, one DYNAMIC (DYNAMIC2 with `wide`) PREPARE whose text is
 * `create proc <id> as <sql>`, never `sql` alone (03 §4.3).
 */
export function encodeDynamicPrepare(
  id: string,
  sql: Uint8Array,
  byteOrder: ByteOrder = 'le',
  wide = false,
): Buffer {
  return encodeDynamicToken(
    { operation: DynamicOperation.PREPARE, status: 0, id, statement: prepareText(id, sql) },
    byteOrder,
    wide,
  );
}

export interface DynamicExecOptions extends LanguageParamsOptions {
  /** Send DYNAMIC2 rather than DYNAMIC. */
  readonly wide: boolean;
  /**
   * Leave the PARAMFMT out (status 0x08): only when the server granted
   * capability 104 and this statement's last execution sent the very same
   * format (03 §4.1).
   */
  readonly suppressFormat?: boolean | undefined;
  /** The PARAMFMT for `params`, if already made ({@link encodeExecFormat}). */
  readonly format?: Buffer | undefined;
}

/**
 * Executes statement `id`: the whole message, DYNAMIC EXEC, then with
 * parameters PARAMFMT (or PARAMFMT2) and PARAMS. Its parameters are
 * positional, their names empty: ASE refuses named ones (error 201, 03
 * §4.3). With `suppressFormat`, the PARAMFMT is left out, as jConnect does
 * on the executions after the first.
 */
export function encodeDynamicExec(
  id: string,
  params: readonly RequestParam[],
  { byteOrder, encodeText, allowWide, wide, suppressFormat = false, format }: DynamicExecOptions,
): Buffer {
  const hasArgs = params.length > 0;
  const suppress = hasArgs && suppressFormat;
  const status =
    (hasArgs ? DynamicStatus.HAS_ARGS : 0) | (suppress ? DynamicStatus.SUPPRESS_PARAMFMT : 0);
  const token = encodeDynamicToken(
    { operation: DynamicOperation.EXEC, status, id, statement: NO_TEXT },
    byteOrder,
    wide,
  );
  if (!hasArgs) return token;
  const parts: Uint8Array[] = [token];
  if (!suppress)
    parts.push(format ?? encodeExecFormat(params, { byteOrder, encodeText, allowWide }));
  parts.push(Uint8Array.of(TokenCode.PARAMS), ...params.map((param) => param.data));
  return Buffer.concat(parts);
}

/** The PARAMFMT (or PARAMFMT2) an execution sends for `params`: what decides whether the next may suppress it. */
export function encodeExecFormat(
  params: readonly RequestParam[],
  { byteOrder, encodeText, allowWide }: LanguageParamsOptions,
): Buffer {
  return encodeParamFormat(
    params.map((param) => param.format),
    byteOrder,
    encodeText,
    allowWide,
  );
}

/** Drops statement `id`: the whole message, DYNAMIC DEALLOC. */
export function encodeDynamicDealloc(
  id: string,
  byteOrder: ByteOrder = 'le',
  wide = false,
): Buffer {
  return encodeDynamicToken(
    { operation: DynamicOperation.DEALLOC, status: 0, id, statement: NO_TEXT },
    byteOrder,
    wide,
  );
}

const NO_TEXT = new Uint8Array(0);
