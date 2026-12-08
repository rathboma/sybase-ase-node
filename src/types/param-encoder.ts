// Parameter values to what PARAMFMT (or PARAMFMT2) and PARAMS carry
// (docs/protocol/02-datatypes.md §3.16, D37): the TDS type a JS value goes
// as, inferred or given (./param-types.ts), and its bytes in the session
// byte order. Every value is checked here, before anything is sent: a
// value its type can't hold is `EPARAM`, and text the session charset
// can't hold `ECHARSET`.
//
// The choices, from the live server and what jConnect sends (02 §3.16):
// strings and binaries by their size, VARCHAR/VARBINARY up to 255 bytes,
// LONGCHAR/LONGBINARY up to 16 384 (longer would be cut there, silently;
// for LONGCHAR, bytes in the server's charset), BLOB beyond (blob type 3
// in the server's charset, as the server doesn't convert it); a string
// the server's charset can't hold as UTF-16 (univarchar), so it isn't
// refused with error 2402, and one with a U+0000 the server's conversion
// would cut there; integers as INTN, a
// Date as BIGDATETIMEN (DATETIMN(8) on a server without it); an untyped NULL as VARBINARY, which converts
// implicitly to every type but text (a VARCHAR NULL can't go into a
// numeric column: error 257). Nothing is sent as SINT1 (it drops the
// connection), TEXT, IMAGE or UNITEXT (refused in language commands).
//
// The type encoders are in ./param-encode/: numbers, dates and times,
// strings and bytes. Whether the server can read a format is the
// session's to check (`ParamContext.capabilities`, src/session/encode.ts).

import { AseError } from '../errors.ts';
import { ByteWriter } from '../protocol/bytes/byte-writer.ts';
import { type ParamFormat, ParamStatus } from '../protocol/tokens/paramfmt.ts';
import { DataType, MAX_DECLARED_LENGTH, UserType } from './datatypes.ts';
import { BlobType } from './lob.ts';
import {
  describeValue,
  type Encoded,
  type ParamContext,
  type TypeEncoder,
  withPrefix,
} from './param-encode/common.ts';
import { INTEGER_FORMATS, NUMERIC_ENCODERS } from './param-encode/numeric.ts';
import { encodeDate, TEMPORAL_ENCODERS } from './param-encode/temporal.ts';
import { inferString, TEXT_ENCODERS } from './param-encode/text.ts';
import {
  isTypedParam,
  type ParamTypeName,
  type ResolvedType,
  resolveType,
  takesLength,
  takesPrecision,
} from './param-types.ts';
import { writeValue } from './values.ts';

export type { Encoded, ParamContext, ServerCapabilities } from './param-encode/common.ts';
export { LONG_PARAM_MAX } from './param-encode/text.ts';

export interface EncodedParam {
  readonly format: ParamFormat;
  /** The value's bytes in PARAMS, length prefix included. */
  readonly data: Buffer;
}

/** A parameter to encode: its `@name`, its value, and how to name it in an error. */
export interface ParamInput {
  readonly name: string;
  readonly value: unknown;
  /** How an error names the parameter (`?2`, `:id`); the name if not given. */
  readonly label?: string;
}

/** A BLOB's usertype in a procedure call, by blob type: text, image, unitext (02 §3.13, LIVE). */
const RPC_BLOB_USERTYPES: ReadonlyMap<number, number> = new Map([
  [BlobType.LONG_CHAR, UserType.TEXT],
  [BlobType.LONG_BINARY, UserType.IMAGE],
  [BlobType.UNICHAR, UserType.UNITEXT],
]);

/**
 * A parameter's value as it is now, for a request that encodes it later
 * (D38): a copy of what the caller could still change, a Uint8Array, a
 * Date, a `{ type, value }` and its type object, so the request sends what
 * the value was when it was made. Anything else is returned as it is:
 * primitives can't change, and what the encoder refuses stays refused.
 */
export function snapshotParam(value: unknown): unknown {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof Date) return new Date(value.getTime());
  if (isTypedParam(value)) {
    const { type } = value;
    return {
      ...value,
      value: snapshotParam(value.value),
      type: typeof type === 'object' && type !== null ? { ...type } : type,
    };
  }
  return value;
}

/**
 * Encodes each parameter (see {@link encodeParam}). An error says which
 * parameter it was about, by its `label`, and keeps its code.
 */
export function encodeParams(params: readonly ParamInput[], ctx: ParamContext): EncodedParam[] {
  return params.map(({ name, value, label }) =>
    withPrefix(`parameter ${label ?? name}`, () => encodeParam(name, value, ctx)),
  );
}

/**
 * The PARAMFMT entry and PARAMS bytes of one parameter. The type is the
 * {@link TypedParam}'s when `value` is one, else inferred from the value
 * (02 §3.16):
 *
 * | Value | Sent as |
 * |---|---|
 * | `null`, `undefined` | VARBINARY NULL |
 * | boolean | BIT |
 * | integer number in int32 / beyond | INTN(4) / INTN(8), or FLTN(8) past 2^53 |
 * | other number | FLTN(8); NaN and ±Infinity are `EPARAM` |
 * | bigint in int64 / uint64 / beyond | INTN(8) / UINTN(8) / NUMN(p, 0), up to 38 digits |
 * | string | VARCHAR, LONGCHAR, BLOB 3; UTF-16 (univarchar, BLOB 5) when the session's or the server's charset can't hold it |
 * | Uint8Array (Buffer) | VARBINARY, LONGBINARY, BLOB 4 |
 * | Date | BIGDATETIMEN, its wall-clock time as `ctx.timeZone` reads it; DATETIMN(8) where the server didn't grant BIGDATETIME |
 *
 * Anything else is `EPARAM`.
 */
export function encodeParam(name: string, value: unknown, ctx: ParamContext): EncodedParam {
  const { encoded, output } = encodeValue(value, ctx, name !== '');
  return frameParam(name, encoded, output, ctx);
}

/** A value's type and data, before it is framed: {@link encodeParam} without the name. */
export function encodeValue(
  value: unknown,
  ctx: ParamContext,
  named = true,
): { readonly encoded: Encoded; readonly output: boolean } {
  // ASE 16.0 misreads only a named numeric input of another size (03 §3.2).
  const sized = ctx.rpc === true && named;
  let encoded: Encoded;
  let output = false;
  if (isTypedParam(value)) {
    let type = resolveType(value);
    if (value.output !== undefined && typeof value.output !== 'boolean') {
      throw new AseError(
        'EPARAM',
        `a typed parameter's output is true or false, not ${describeValue(value.output)}`,
      );
    }
    output = value.output === true;
    // An output's format bounds what comes back: always the declared size.
    if (sized || (ctx.rpc && output)) checkCallPrecision(type);
    let initial = value.value ?? null;
    if (output) {
      if (type.type === 'text' || type.type === 'unitext' || type.type === 'image') {
        // LIVE (16.0 and 15.7): the value comes back as a BLOB 6-8 locator.
        throw new AseError(
          'EPARAM',
          `a ${type.type} output parameter comes back as a LOB locator, which the driver can't read yet: select the value in the procedure instead`,
        );
      }
      type = widest(type);
      // A bit is never NULL: one passed NULL is error 245 (LIVE).
      if (type.type === 'bit' && initial === null) initial = false;
    }
    encoded = encodeTyped(initial, type, ctx);
  } else {
    encoded = infer(value, ctx, sized);
  }
  return { encoded, output };
}

/**
 * The PARAMFMT entry and PARAMS bytes of an encoded value: its usertype
 * fixed for a procedure call's BLOB, and vetted by `ctx.capabilities`.
 */
export function frameParam(
  name: string,
  encoded: Encoded,
  output: boolean,
  ctx: ParamContext,
): EncodedParam {
  const { info, data } = encoded;
  let { userType = 0 } = encoded;
  if ((ctx.lobUserTypes ?? ctx.rpc) && info.dataType === DataType.BLOB) {
    userType = RPC_BLOB_USERTYPES.get(info.blobType ?? 0) ?? userType;
  }
  ctx.capabilities?.checkFormat(info, userType);
  const status = (data === null ? ParamStatus.NULL_ALLOWED : 0) | (output ? ParamStatus.RETURN : 0);
  const writer = new ByteWriter(ctx.byteOrder, (data?.length ?? 0) + 8);
  writeValue(writer, info, data);
  return {
    format: { name, status, userType, ...info, locale: '' },
    data: writer.toBuffer(),
  };
}

/**
 * A char or binary output parameter's type at the longest length where
 * the caller gave none, since the declared length bounds what comes back
 * (LIVE, 03 §3.2): the server answers LONGCHAR or LONGBINARY at 16 384
 * bytes or more, and returns the value whole.
 */
function widest(type: ResolvedType): ResolvedType {
  return takesLength(type.type) && type.length === undefined
    ? { ...type, length: MAX_DECLARED_LENGTH }
    : type;
}

/**
 * In a procedure call, a named or output numeric or decimal parameter
 * needs its precision, and should have the procedure's precision and
 * scale (a positional input may leave them out: the server converts it,
 * LIVE on 16.0 and 15.7): ASE 16.0 SP03 misreads a **named** one
 * declared otherwise, storing wrong values or killing the server task,
 * and keeps the misreading in the procedure's cached plan (LIVE, 03 §3.2). So none goes at a size the
 * caller didn't give.
 */
function checkCallPrecision(type: ResolvedType): void {
  if (takesPrecision(type.type) && type.precision === undefined) {
    throw new AseError(
      'EPARAM',
      `a named or output ${type.type} parameter of a procedure call needs the precision and scale the procedure declares (sql.Decimal(10, 2)): ASE 16.0 misreads a named one of another size, and an output comes back at its format's. A positional input may leave them out`,
    );
  }
}

/** A value's type, inferred; `sized`: a numeric must have a size of the caller's (see `checkCallPrecision`). */
function infer(value: unknown, ctx: ParamContext, sized: boolean): Encoded {
  if (value === null || value === undefined) return encodeTyped(null, { type: 'varbinary' }, ctx);
  switch (typeof value) {
    case 'boolean':
      return encodeTyped(value, { type: 'bit' }, ctx);
    case 'number':
      if (Number.isSafeInteger(value)) {
        const type = value >= -0x8000_0000 && value <= 0x7fff_ffff ? 'int' : 'bigint';
        return encodeTyped(value, { type }, ctx);
      }
      return encodeTyped(value, { type: 'float' }, ctx);
    case 'bigint':
      if (value >= INT64.min && value <= INT64.max)
        return encodeTyped(value, { type: 'bigint' }, ctx);
      if (value > 0n && value <= UINT64.max) {
        return encodeTyped(value, { type: 'unsigned bigint' }, ctx);
      }
      // As NUMN at its own precision, which a procedure call can't take.
      if (sized) checkCallPrecision({ type: 'numeric' });
      return encodeTyped(value, { type: 'numeric' }, ctx);
    case 'string':
      return inferString(value, ctx);
    case 'object':
      if (value instanceof Uint8Array) return encodeTyped(value, { type: 'varbinary' }, ctx);
      if (value instanceof Date) return encodeDate(value, ctx);
      break;
    case 'undefined':
    case 'symbol':
    case 'function':
      break;
  }
  throw new AseError('EPARAM', `${describeValue(value)} can't be sent as a parameter`);
}

/** `value` as `type`, whatever type it would be inferred as. */
export function encodeTyped(value: unknown, type: ResolvedType, ctx: ParamContext): Encoded {
  return ENCODERS[type.type](value === undefined ? null : value, type, ctx);
}

const { bigint: INT64, 'unsigned bigint': UINT64 } = INTEGER_FORMATS;

const ENCODERS: { readonly [K in ParamTypeName]: TypeEncoder } = {
  ...NUMERIC_ENCODERS,
  ...TEMPORAL_ENCODERS,
  ...TEXT_ENCODERS,
};
