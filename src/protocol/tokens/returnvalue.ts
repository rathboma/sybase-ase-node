// TDS_RETURNVALUE (0xAC): one output parameter of a procedure, the legacy
// form ASE sends instead of PARAMFMT2 + PARAMS when the session didn't
// get WIDETABLE (docs/protocol/03 §3.3, LIVE).

import { readTypeInfo } from '../../types/datatypes.ts';
import { readValue, type Value } from '../../types/values.ts';
import type { ByteReader } from '../bytes/byte-reader.ts';
import type { ParamFormat } from './paramfmt.ts';
import { readText8 } from './text.ts';
import type { ParseContext } from './token-stream-parser.ts';

export interface ReturnValueToken {
  readonly type: 'RETURNVALUE';
  /** The parameter's format, as a PARAMFMT entry would give it (no locale: empty). */
  readonly format: ParamFormat;
  readonly value: Value;
}

/**
 * After the u16 length: `u8` length + name, `u8` status, `i32` usertype,
 * `u8` datatype, the type information (02 §2.1), then the value as PARAMS
 * would carry it. Unlike a PARAMFMT entry, no locale (LIVE, 16.0 and 15.7:
 * `02 '@b' 01 02000000 27 ff 04 'out5'`). Leaves the parameter format of
 * the context alone.
 */
export function decodeReturnValue(reader: ByteReader, ctx: ParseContext): ReturnValueToken {
  const name = readText8(reader, ctx);
  const status = reader.u8();
  const userType = reader.i32();
  const info = readTypeInfo(reader, reader.u8(), ctx);
  const format: ParamFormat = { name, status, userType, ...info, locale: '' };
  return { type: 'RETURNVALUE', format, value: readValue(reader, format, ctx) };
}
