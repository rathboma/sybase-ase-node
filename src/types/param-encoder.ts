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

import type { Charset } from '../charset/index.ts';
import { encodeUtf16 } from '../charset/utf16.ts';
import { AseError } from '../errors.ts';
import type { ByteOrder } from '../protocol/bytes/byte-reader.ts';
import { ByteWriter } from '../protocol/bytes/byte-writer.ts';
import { RequestCapability } from '../protocol/capabilities.ts';
import { type ParamFormat, ParamStatus } from '../protocol/tokens/paramfmt.ts';
import { DataType, MAX_DECLARED_LENGTH, type TypeInfo, UserType } from './datatypes.ts';
import {
  BIG_DATETIME_UNIX_DAY,
  civilDays,
  parseDateTime,
  parseTime,
  ticksOfDay,
  UNIX_EPOCH_DAY,
  US_PER_DAY_NUMBER,
  US_PER_MINUTE,
  type WallClock,
  wallClockOf,
} from './datetime.ts';
import {
  type Decimal,
  digitCount,
  isDecimalLiteral,
  numberToDecimal,
  parseDecimal,
  rescale,
} from './decimal.ts';
import { BlobType } from './lob.ts';
import { MONEY_SCALE, writeMoney, writeShortMoney } from './money.ts';
import { MAX_PRECISION, numericLength, writeNumeric } from './numeric.ts';
import {
  isTypedParam,
  type ParamTypeName,
  type ResolvedType,
  resolveType,
  takesLength,
  takesPrecision,
} from './param-types.ts';
import type { TimeZoneMode } from './type-options.ts';
import { writeValue } from './values.ts';

/** What the encoder needs from the session. */
export interface ParamContext {
  /** The session byte order: numbers and UTF-16 go in it. */
  readonly byteOrder: ByteOrder;
  /**
   * The session charset, which VARCHAR and LONGCHAR data and names are
   * sent in, and which the server converts from.
   */
  readonly charset: Charset;
  /**
   * The server's own charset, or `undefined` when the driver has no codec
   * for it (02 §5.5). It decides three things (LIVE, 02 §3.9, §3.13):
   * whether the server holds a string (one it can't hold goes as UTF-16
   * when no type is given, as VARCHAR would be refused with error 2402);
   * how long a string is where LONGCHAR's 16 384-byte cap counts it, after
   * conversion; and the bytes of a BLOB of blob type 3, which the server
   * takes as they are, in its own charset. Unknown, only ASCII counts as
   * held. UTF-16 costs a varchar index (LIVE: a table scan), so it should
   * be known.
   */
  readonly serverCharset: Charset | undefined;
  /** Which fields of a Date are its wall-clock time (D33): the same reading the decoders give. */
  readonly timeZone: TimeZoneMode;
  /**
   * The request capabilities the server granted (01 §5), or `undefined`
   * to assume it has every one. A parameter whose type needs one it
   * didn't grant is `EPARAM` (02 §6): an older server can't read it.
   */
  readonly granted?: ReadonlySet<number> | undefined;
  /**
   * The parameters are a procedure call's (DBRPC), not a language
   * command's: a BLOB then takes the usertype of the LOB type it stands
   * for (19 text, 20 image, 36 unitext), as a language command refuses
   * (error 3811) and a call needs (with 0, error 3805 on 16.0, the
   * connection dropped on 15.7; LIVE, 02 §3.13); and a named or output
   * numeric or decimal parameter must give its precision (`EPARAM`), as
   * 16.0 misreads a named one of another size than the procedure's
   * (03 §3.2). A positional input may leave it out.
   */
  readonly rpc?: boolean | undefined;
  /**
   * A BLOB takes the usertype of the LOB type it stands for, as in a
   * procedure call, without `rpc`'s precision rule: a prepared statement's
   * execution, whose parameters are positional and need the usertypes as
   * a call's do (LIVE, 03 §4.3). Default: `rpc`.
   */
  readonly lobUserTypes?: boolean | undefined;
}

/** A parameter, encoded: its PARAMFMT entry and its value as PARAMS carries it. */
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

/**
 * The most bytes a VARCHAR, VARBINARY, CHAR or BINARY value holds: a `u8`
 * length.
 */
const SHORT_MAX = 255;
/**
 * The most bytes of a LONGCHAR or LONGBINARY parameter the server keeps:
 * it cuts the rest without a word (LIVE). Longer values go as BLOB, as
 * jConnect sends them past exactly this size.
 */
export const LONG_PARAM_MAX = 16_384;

/** A BLOB's usertype in a procedure call, by blob type: text, image, unitext (02 §3.13, LIVE). */
const RPC_BLOB_USERTYPES: ReadonlyMap<number, number> = new Map([
  [BlobType.LONG_CHAR, UserType.TEXT],
  [BlobType.LONG_BINARY, UserType.IMAGE],
  [BlobType.UNICHAR, UserType.UNITEXT],
]);

/** A type and data to send: the encoder's result before it's framed. */
export interface Encoded {
  readonly info: TypeInfo;
  readonly userType?: number;
  /** The value's data, without its length prefix; `null` for NULL. */
  readonly data: Uint8Array | null;
}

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
  return params.map(({ name, value, label }) => {
    try {
      return encodeParam(name, value, ctx);
    } catch (error) {
      if (!(error instanceof AseError)) throw error;
      throw new AseError(error.code, `parameter ${label ?? name}: ${error.message}`, {
        cause: error,
      });
    }
  });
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
        `a typed parameter's output is true or false, not ${describe(value.output)}`,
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
 * fixed for a procedure call's BLOB, checked against what the server
 * granted.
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
  if (ctx.granted !== undefined) checkGranted(info, userType, ctx.granted);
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

/**
 * Throws `EPARAM` when the server didn't grant a request capability the
 * type needs to be read (02 §6). The base types (10-32) every server
 * grants aren't checked, nor LONGCHAR and LONGBINARY, which ASE takes
 * without them (LIVE).
 */
function checkGranted(info: TypeInfo, userType: number, granted: ReadonlySet<number>): void {
  for (const name of neededCapabilities(info, userType)) {
    const bit = RequestCapability[name];
    if (granted.has(bit)) continue;
    throw new AseError(
      'EPARAM',
      `it would be sent as ${wireType(info, userType)}, which the server can't take: it didn't grant request capability ${bit} (${name}). Give the parameter a type the server has`,
    );
  }
}

type CapabilityName = keyof typeof RequestCapability;

function neededCapabilities(info: TypeInfo, userType: number): readonly CapabilityName[] {
  switch (info.dataType) {
    case DataType.INTN:
      return info.length === 8 ? ['DATA_INT8'] : [];
    case DataType.UINTN:
      return ['DATA_UINTN'];
    case DataType.DATEN:
      return ['DATA_DATE'];
    case DataType.TIMEN:
      return ['DATA_TIME'];
    case DataType.BIGDATETIMEN:
    case DataType.BIGTIMEN:
      return ['DATA_BIGDATETIME', 'DATA_USECS'];
    case DataType.LONGBINARY:
      return userType === UserType.UNICHAR || userType === UserType.UNIVARCHAR
        ? ['DATA_NLBIN']
        : [];
    case DataType.BLOB:
      if (info.blobType === BlobType.LONG_CHAR) return ['OBJECT_CHAR'];
      if (info.blobType === BlobType.LONG_BINARY) return ['OBJECT_BINARY'];
      if (info.blobType === BlobType.UNICHAR) return ['REQ_BLOB_NCHAR_16'];
      return [];
    default:
      return [];
  }
}

/** How a parameter goes on the wire, for messages: `INTN(8)`, `BLOB 5`, `LONGBINARY usertype 35`. */
function wireType(info: TypeInfo, userType: number): string {
  switch (info.dataType) {
    case DataType.INTN:
    case DataType.UINTN:
      return `${info.dataType === DataType.INTN ? 'INTN' : 'UINTN'}(${info.length})`;
    case DataType.DATEN:
      return 'DATEN';
    case DataType.TIMEN:
      return 'TIMEN';
    case DataType.BIGDATETIMEN:
      return 'BIGDATETIMEN';
    case DataType.BIGTIMEN:
      return 'BIGTIMEN';
    case DataType.LONGBINARY:
      return `LONGBINARY usertype ${userType}`;
    case DataType.BLOB:
      return `BLOB ${info.blobType}`;
    default:
      return `datatype 0x${info.dataType.toString(16)}`;
  }
}

const ASCII = /^[\0-\x7f]*$/;

/**
 * `text` in `charset`, or `undefined` when the charset can't hold it.
 * Anything but `ECHARSET` (a codec that fails) is thrown.
 */
function tryEncode(charset: Charset, text: string): Buffer | undefined {
  try {
    return charset.encode(text);
  } catch (error) {
    if (error instanceof AseError && error.code === 'ECHARSET') return undefined;
    throw error;
  }
}

/**
 * `text` in the server's own charset: as a BLOB of blob type 3 carries it,
 * and as long as LONGCHAR's cap counts it. `undefined` when the server's
 * charset can't hold it, or is unknown and `text` isn't ASCII, which every
 * ASE charset holds as ASCII.
 */
function serverBytes(text: string, ctx: ParamContext): Buffer | undefined {
  const { serverCharset } = ctx;
  if (serverCharset === undefined)
    return ASCII.test(text) ? Buffer.from(text, 'latin1') : undefined;
  return tryEncode(serverCharset, text);
}

/** The server converts char data from the session charset: unless both are the same charset, as far as the driver knows. */
function converts(ctx: ParamContext): boolean {
  return ctx.serverCharset?.name !== ctx.charset.name;
}

/**
 * A string the server cuts at its first U+0000 when it converts it from
 * the session charset (LIVE, 16.0 and 15.7, VARCHAR and LONGCHAR alike;
 * not without conversion, and not as UTF-16 or a BLOB of blob type 3).
 */
function cutByConversion(text: string, ctx: ParamContext): boolean {
  return text.includes('\0') && converts(ctx);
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
      if (value >= INT64_MIN && value <= INT64_MAX)
        return encodeTyped(value, { type: 'bigint' }, ctx);
      if (value > 0n && value <= UINT64_MAX) {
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
  throw new AseError('EPARAM', `${describe(value)} can't be sent as a parameter`);
}

/**
 * A Date goes as BIGDATETIMEN, exact to the ms, where the server granted
 * the capabilities for it (93, 94), and as DATETIMN(8), rounded to 1/300 s,
 * where it didn't (ASE before 15.5, gateways, other TDS 5.0 servers), as
 * SAP's drivers keep the newer temporal types behind a capability
 * (02 §3.7, §6; rounding §3.6). A JS Date has no microseconds to lose, and
 * ASE rounds a bigdatetime into a datetime column the same way (LIVE).
 */
function encodeDate(value: Date, ctx: ParamContext): Encoded {
  const { granted } = ctx;
  if (
    granted === undefined ||
    (granted.has(RequestCapability.DATA_BIGDATETIME) && granted.has(RequestCapability.DATA_USECS))
  ) {
    return encodeTyped(value, { type: 'bigdatetime' }, ctx);
  }
  try {
    return encodeTyped(value, { type: 'datetime' }, ctx);
  } catch (error) {
    if (!(error instanceof AseError)) throw error;
    throw new AseError(
      'EPARAM',
      `${error.message} (a Date goes as a datetime, as the server didn't grant request capabilities 93 and 94 for bigdatetime)`,
    );
  }
}

/**
 * A string with no type given (02 §3.16): VARCHAR up to 255 bytes, then
 * LONGCHAR up to 16 384 bytes in the server's charset, then a BLOB of blob
 * type 3, when the session's charset and the server's both hold it; else
 * UTF-16, which the server converts to whatever it's stored as (02 §5.3).
 * Also UTF-16 when the server would cut it at a U+0000 converting it.
 */
function inferString(text: string, ctx: ParamContext): Encoded {
  const value = nonEmpty(text);
  const session = tryEncode(ctx.charset, value);
  const server = session === undefined ? undefined : serverBytes(value, ctx);
  if (session === undefined || server === undefined || cutByConversion(value, ctx)) {
    return unicodeData(value, 'univarchar', undefined, ctx);
  }
  if (session.length <= SHORT_MAX) return shortChar(session, 'varchar', undefined);
  if (server.length <= LONG_PARAM_MAX) return longChar(session, undefined);
  return blob(BlobType.LONG_CHAR, server);
}

/** `value` as `type`, whatever type it would be inferred as. */
export function encodeTyped(value: unknown, type: ResolvedType, ctx: ParamContext): Encoded {
  return ENCODERS[type.type](value === undefined ? null : value, type, ctx);
}

type TypeEncoder = (value: unknown, type: ResolvedType, ctx: ParamContext) => Encoded;

// Integers --------------------------------------------------------------

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const UINT64_MAX = 2n ** 64n - 1n;

/**
 * An integer type as INTN or UINTN of `size` bytes: never INT1/SINT1 or
 * the fixed types, whose NULL can't be sent. INTN(1) is unsigned (02 §3.2).
 */
function integer(dataType: number, size: 1 | 2 | 4 | 8, min: bigint, max: bigint): TypeEncoder {
  const info: TypeInfo = { dataType, length: size };
  const signed = min < 0n;
  return (value, type, ctx) => {
    if (value === null) return { info, data: null };
    const n = toInteger(value, type.type);
    if (n < min || n > max) {
      throw new AseError('EPARAM', `${n} is out of ${type.type}'s range, ${min} to ${max}`);
    }
    const w = new ByteWriter(ctx.byteOrder, 8);
    if (size === 1) w.u8(Number(n));
    else if (size === 2) signed ? w.i16(Number(n)) : w.u16(Number(n));
    else if (size === 4) signed ? w.i32(Number(n)) : w.u32(Number(n));
    else signed ? w.i64(n) : w.u64(n);
    return { info, data: w.toBuffer() };
  };
}

/** An integer number, a bigint, or a string of decimal digits with an optional sign. */
function toInteger(value: unknown, type: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^[+-]?\d+$/.test(value)) return BigInt(value);
  throw expected(value, type, 'an integer: a whole number, a bigint or a string of digits');
}

// Floating point --------------------------------------------------------

function float(size: 4 | 8): TypeEncoder {
  const info: TypeInfo = { dataType: DataType.FLTN, length: size };
  return (value, type, ctx) => {
    if (value === null) return { info, data: null };
    let n: number | undefined;
    if (typeof value === 'number') n = value;
    else if (typeof value === 'bigint') n = Number(value);
    else if (typeof value === 'string' && isDecimalLiteral(value)) n = Number(value);
    if (n === undefined) throw expected(value, type.type, 'a number or a numeric string');
    // ASE refuses NaN and ±Infinity with error 3622 (02 §3.3); a real
    // overflows to Infinity.
    if (!Number.isFinite(size === 4 ? Math.fround(n) : n)) {
      throw new AseError(
        'EPARAM',
        `${n} is out of ${type.type}'s range: ASE has no NaN or infinity`,
      );
    }
    const w = new ByteWriter(ctx.byteOrder, 8);
    return { info, data: (size === 4 ? w.f32(n) : w.f64(n)).toBuffer() };
  };
}

// BIT -------------------------------------------------------------------

const bit: TypeEncoder = (value, type) => {
  // BIT has no NULL; INTN(1), which ASE converts, has (02 §3.4).
  if (value === null) return { info: { dataType: DataType.INTN, length: 1 }, data: null };
  if (typeof value === 'boolean' || value === 0 || value === 1) {
    return { info: { dataType: DataType.BIT }, data: Uint8Array.of(value ? 1 : 0) };
  }
  throw expected(value, type.type, 'a boolean, 0 or 1');
};

// Exact numerics --------------------------------------------------------

/** A number, bigint or decimal string as an exact decimal. A number is the decimal it prints as. */
function toDecimal(value: unknown, type: string): Decimal {
  let decimal: Decimal | undefined;
  if (typeof value === 'bigint') {
    decimal = { negative: value < 0n, magnitude: value < 0n ? -value : value, scale: 0 };
  } else if (typeof value === 'number') {
    decimal = numberToDecimal(value);
    if (decimal === undefined) {
      throw new AseError(
        'EPARAM',
        `${value} is out of ${type}'s range: ASE has no NaN or infinity`,
      );
    }
  } else if (typeof value === 'string') {
    decimal = parseDecimal(value);
  }
  if (decimal === undefined) throw expected(value, type, 'a number, a bigint or a decimal string');
  return decimal;
}

/**
 * NUMERIC or DECIMAL at the type's precision and scale, or the value's own
 * (02 §3.8): rounded half away from zero to the scale, refused when its
 * whole part has more digits than the precision leaves. The length is
 * the one ASE sends for the precision, in the format and the data alike,
 * so the two agree.
 */
function exact(dataType: number): TypeEncoder {
  return (value, type, ctx) => {
    if (value === null) {
      const precision = type.precision ?? MAX_PRECISION;
      const scale = type.scale ?? 0;
      const info = { dataType, length: numericLength(precision), precision, scale };
      return { info, data: null };
    }
    let decimal = toDecimal(value, type.type);
    // numeric(p) is numeric(p, 0), as in SQL; with neither, the value's own.
    const scale = type.scale ?? (type.precision === undefined ? decimal.scale : 0);
    if (scale > MAX_PRECISION) {
      throw new AseError(
        'EPARAM',
        `${format(decimal)} has ${scale} digits after the point: ${type.type} holds at most ${MAX_PRECISION}`,
      );
    }
    decimal = rescale(decimal, scale);
    const digits = digitCount(decimal.magnitude);
    const precision = type.precision ?? Math.max(digits, scale, 1);
    if (precision > MAX_PRECISION || (decimal.magnitude !== 0n && digits > precision)) {
      const declared = type.precision === undefined ? '' : `(${precision}, ${scale})`;
      throw new AseError(
        'EPARAM',
        `${format(decimal)} has too many digits for ${type.type}${declared}, which holds ${Math.min(precision, MAX_PRECISION)}`,
      );
    }
    const length = numericLength(precision);
    const w = new ByteWriter(ctx.byteOrder, length);
    writeNumeric(w, decimal.negative, decimal.magnitude, length);
    return { info: { dataType, length, precision, scale }, data: w.toBuffer() };
  };
}

const MONEY_MIN = INT64_MIN;
const MONEY_MAX = INT64_MAX;
const SMALLMONEY_MIN = -(2n ** 31n);
const SMALLMONEY_MAX = 2n ** 31n - 1n;

/** MONEYN of 8 (money) or 4 (smallmoney) bytes: the value × 10 000, rounded half away from zero as ASE rounds it (LIVE). */
function money(size: 4 | 8): TypeEncoder {
  const info: TypeInfo = { dataType: DataType.MONEYN, length: size };
  const [min, max] = size === 8 ? [MONEY_MIN, MONEY_MAX] : [SMALLMONEY_MIN, SMALLMONEY_MAX];
  return (value, type, ctx) => {
    if (value === null) return { info, data: null };
    const decimal = rescale(toDecimal(value, type.type), MONEY_SCALE);
    const units = decimal.negative ? -decimal.magnitude : decimal.magnitude;
    if (units < min || units > max) {
      throw new AseError(
        'EPARAM',
        `${format(decimal)} is out of ${type.type}'s range, ${format(fromUnits(min))} to ${format(fromUnits(max))}`,
      );
    }
    const w = new ByteWriter(ctx.byteOrder, 8);
    if (size === 8) writeMoney(w, units);
    else writeShortMoney(w, units);
    return { info, data: w.toBuffer() };
  };
}

function fromUnits(units: bigint): Decimal {
  return { negative: units < 0n, magnitude: units < 0n ? -units : units, scale: MONEY_SCALE };
}

function format({ negative, magnitude, scale }: Decimal): string {
  const digits = magnitude.toString().padStart(scale + 1, '0');
  const point = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return negative ? `-${point}` : point;
}

// Dates and times -------------------------------------------------------

/** 1753-01-01, the first day of datetime, as days since 1970-01-01. */
const DATETIME_MIN_DAY = civilDays(1753, 1, 1);
/** 9999-12-31, the last day of every date type. */
const MAX_DAY = civilDays(9999, 12, 31);
/** 0001-01-01, the first day of date and bigdatetime. */
const MIN_DAY = civilDays(1, 1, 1);
/** 1900-01-01 and 2079-06-06 23:59, smalldatetime's range: days since 1900 and minutes in a u16 each. */
const SMALLDATETIME_MIN_DAY = -UNIX_EPOCH_DAY;
const SMALLDATETIME_MAX_DAY = 0xffff - UNIX_EPOCH_DAY;

/** A Date's or a `YYYY-MM-DD[ HH:MM[:SS[.ffffff]]]` string's wall-clock time. */
function toWallClock(value: unknown, type: string, ctx: ParamContext): WallClock {
  let clock: WallClock | undefined;
  if (value instanceof Date) {
    clock = wallClockOf(value, ctx.timeZone);
    if (clock === undefined) throw new AseError('EPARAM', `an invalid Date can't be a ${type}`);
  } else if (typeof value === 'string') {
    clock = parseDateTime(value);
  }
  if (clock === undefined) {
    throw expected(value, type, 'a Date or a string such as 2026-10-12 13:14:15.123');
  }
  return clock;
}

/** The time of day, in microseconds, of a Date or of an `HH:MM[:SS[.ffffff]]` or date-and-time string. */
function toTimeOfDay(value: unknown, type: string, ctx: ParamContext): number {
  const us =
    typeof value === 'string'
      ? (parseTime(value) ?? parseDateTime(value)?.us)
      : value instanceof Date
        ? toWallClock(value, type, ctx).us
        : undefined;
  if (us === undefined) throw expected(value, type, 'a Date or a string such as 13:14:15.123');
  return us;
}

function checkDay(days: number, min: number, type: string, first: string): void {
  if (days < min || days > MAX_DAY) {
    throw new AseError('EPARAM', `the date is out of ${type}'s range, ${first} to 9999-12-31`);
  }
}

const DATETIMN8: TypeInfo = { dataType: DataType.DATETIMN, length: 8 };
const DATETIMN4: TypeInfo = { dataType: DataType.DATETIMN, length: 4 };
const DATEN: TypeInfo = { dataType: DataType.DATEN, length: 4 };
const TIMEN: TypeInfo = { dataType: DataType.TIMEN, length: 4 };
/** BIGDATETIMEN and BIGTIMEN formats: length 8, then 6, as every live format has it (02 §2.1). */
const BIGDATETIMEN: TypeInfo = { dataType: DataType.BIGDATETIMEN, length: 8, scale: 6 };
const BIGTIMEN: TypeInfo = { dataType: DataType.BIGTIMEN, length: 8, scale: 6 };

/**
 * DATETIMN(8): days since 1900-01-01, then ticks of 1/300 s, rounded as
 * ASE rounds a string or a bigdatetime (cut to the ms, then to the nearest
 * tick, never into the next second; LIVE).
 */
const datetime: TypeEncoder = (value, type, ctx) => {
  if (value === null) return { info: DATETIMN8, data: null };
  const { days, us } = toWallClock(value, type.type, ctx);
  checkDay(days, DATETIME_MIN_DAY, type.type, '1753-01-01');
  const w = new ByteWriter(ctx.byteOrder, 8).i32(days + UNIX_EPOCH_DAY).u32(ticksOfDay(us));
  return { info: DATETIMN8, data: w.toBuffer() };
};

/**
 * DATETIMN(4): days since 1900-01-01 and minutes since midnight, each a
 * `u16`, rounded to the nearest minute (30 s and up rounds up, into the
 * next day if need be). The server doesn't check the minutes (it echoes
 * 1440 as garbage, LIVE), so they're always made right here.
 */
const smalldatetime: TypeEncoder = (value, type, ctx) => {
  if (value === null) return { info: DATETIMN4, data: null };
  const clock = toWallClock(value, type.type, ctx);
  let { days } = clock;
  let minutes = Math.floor((clock.us + US_PER_MINUTE / 2) / US_PER_MINUTE);
  if (minutes === 1440) {
    days += 1;
    minutes = 0;
  }
  if (days < SMALLDATETIME_MIN_DAY || days > SMALLDATETIME_MAX_DAY) {
    throw new AseError(
      'EPARAM',
      `the date is out of smalldatetime's range, 1900-01-01 00:00 to 2079-06-06 23:59`,
    );
  }
  const w = new ByteWriter(ctx.byteOrder, 4).u16(days + UNIX_EPOCH_DAY).u16(minutes);
  return { info: DATETIMN4, data: w.toBuffer() };
};

/** DATEN: days since 1900-01-01, of a Date's or a string's date. */
const date: TypeEncoder = (value, type, ctx) => {
  if (value === null) return { info: DATEN, data: null };
  const { days } = toWallClock(value, type.type, ctx);
  checkDay(days, MIN_DAY, type.type, '0001-01-01');
  return {
    info: DATEN,
    data: new ByteWriter(ctx.byteOrder, 4).i32(days + UNIX_EPOCH_DAY).toBuffer(),
  };
};

/** TIMEN: ticks of 1/300 s since midnight, rounded as datetime's are. */
const time: TypeEncoder = (value, type, ctx) => {
  if (value === null) return { info: TIMEN, data: null };
  const ticks = ticksOfDay(toTimeOfDay(value, type.type, ctx));
  return { info: TIMEN, data: new ByteWriter(ctx.byteOrder, 4).i32(ticks).toBuffer() };
};

/** BIGDATETIMEN: microseconds since 0000-01-01 (02 §3.7). */
const bigdatetime: TypeEncoder = (value, type, ctx) => {
  if (value === null) return { info: BIGDATETIMEN, data: null };
  const { days, us } = toWallClock(value, type.type, ctx);
  checkDay(days, MIN_DAY, type.type, '0001-01-01');
  const total = BigInt(days + BIG_DATETIME_UNIX_DAY) * BigInt(US_PER_DAY_NUMBER) + BigInt(us);
  return { info: BIGDATETIMEN, data: new ByteWriter(ctx.byteOrder, 8).u64(total).toBuffer() };
};

/** BIGTIMEN: microseconds since midnight. */
const bigtime: TypeEncoder = (value, type, ctx) => {
  if (value === null) return { info: BIGTIMEN, data: null };
  const us = toTimeOfDay(value, type.type, ctx);
  return { info: BIGTIMEN, data: new ByteWriter(ctx.byteOrder, 8).u64(BigInt(us)).toBuffer() };
};

// Character and binary data ---------------------------------------------

/**
 * ASE has no empty string or binary: it stores `''` as `' '` and an empty
 * binary as `0x00`, and a length of 0 is NULL (02 §3.9-3.10). So an empty
 * value is sent as what ASE would store.
 */
function nonEmpty(text: string): string {
  return text === '' ? ' ' : text;
}

function toText(value: unknown, type: string): string {
  if (typeof value !== 'string') throw expected(value, type, 'a string');
  return value;
}

function toBytes(value: unknown, type: string): Uint8Array {
  if (!(value instanceof Uint8Array)) throw expected(value, type, 'a Uint8Array or Buffer');
  return value.length === 0 ? Uint8Array.of(0) : value;
}

/** The declared length of a format, in bytes: the type's, made room for the value, else `fallback`. */
function declared(length: number | undefined, size: number, fallback: number): number {
  return length === undefined ? fallback : Math.max(length, size);
}

/** CHAR or VARCHAR: up to 255 bytes in the session charset. */
function shortChar(
  bytes: Uint8Array | null,
  type: 'char' | 'varchar',
  length: number | undefined,
): Encoded {
  const dataType = type === 'char' ? DataType.CHAR : DataType.VARCHAR;
  return {
    info: { dataType, length: declared(length, bytes?.length ?? 0, SHORT_MAX) },
    data: bytes,
  };
}

/** LONGCHAR: in the session charset, up to 16 384 bytes once in the server's (02 §3.9). */
function longChar(bytes: Uint8Array | null, length: number | undefined): Encoded {
  const size = bytes?.length ?? 0;
  return {
    info: { dataType: DataType.LONGCHAR, length: declared(length, size, MAX_DECLARED_LENGTH) },
    data: bytes,
  };
}

/**
 * The most bytes a UTF-16 code unit takes in any ASE charset (utf8 three,
 * gb18030 four for a pair of two): bounds a string's length in a server
 * charset the driver has no codec for.
 */
const MAX_BYTES_PER_UNIT = 4;

/**
 * Char data of a char or varchar type (02 §3.9): CHAR or VARCHAR up to 255
 * bytes, LONGCHAR while the server's charset holds it in 16 384 bytes,
 * which is where the server cuts it after converting it (LIVE), then a
 * BLOB of blob type 3 in the server's charset, which the server doesn't
 * convert (LIVE). Past LONGCHAR, a string the server's charset can't hold,
 * or that the driver can't put in it, goes as UTF-16 (a BLOB of blob type
 * 5), which the server converts or refuses (2402) where it's stored. A
 * string with a U+0000 the server's conversion would cut at is `EPARAM`.
 */
function charText(
  text: string,
  type: 'char' | 'varchar',
  length: number | undefined,
  ctx: ParamContext,
): Encoded {
  const session = ctx.charset.encode(text);
  if (cutByConversion(text, ctx)) {
    throw new AseError(
      'EPARAM',
      `the server cuts a ${type} at its U+0000 when it converts it from the session charset ${ctx.charset.name}: send it as univarchar, or as bytes`,
    );
  }
  if (session.length <= SHORT_MAX && (length ?? 0) <= SHORT_MAX)
    return shortChar(session, type, length);
  const server = serverBytes(text, ctx);
  // Unknown: an upper bound. Not held: the server refuses it (2402) whatever its length.
  const serverLength =
    server?.length ??
    (ctx.serverCharset === undefined ? text.length * MAX_BYTES_PER_UNIT : session.length);
  if (serverLength <= LONG_PARAM_MAX) return longChar(session, length);
  if (server !== undefined) return blob(BlobType.LONG_CHAR, server);
  return blob(BlobType.UNICHAR, encodeUtf16(text, ctx.byteOrder));
}

/**
 * UTF-16 in the session byte order: LONGBINARY with usertype 34 (unichar)
 * or 35 (univarchar) up to 16 384 bytes (02 §3.11), a BLOB of blob type 5
 * beyond. `length` counts characters, two bytes each.
 */
function unicodeData(
  text: string | null,
  type: 'unichar' | 'univarchar',
  length: number | undefined,
  ctx: ParamContext,
): Encoded {
  const bytes = text === null ? null : encodeUtf16(text, ctx.byteOrder);
  const size = bytes?.length ?? 0;
  if (size <= LONG_PARAM_MAX) {
    const bytesLength =
      length === undefined ? undefined : Math.min(length * 2, MAX_DECLARED_LENGTH);
    return {
      info: {
        dataType: DataType.LONGBINARY,
        length: declared(bytesLength, size, MAX_DECLARED_LENGTH),
      },
      userType: type === 'unichar' ? UserType.UNICHAR : UserType.UNIVARCHAR,
      data: bytes,
    };
  }
  return blob(BlobType.UNICHAR, bytes);
}

/** Bytes by their size: BINARY or VARBINARY up to 255, LONGBINARY up to 16 384, a BLOB of blob type 4 beyond. */
function binaryData(
  bytes: Uint8Array | null,
  type: 'binary' | 'varbinary',
  length: number | undefined,
): Encoded {
  const size = bytes?.length ?? 0;
  if (size <= SHORT_MAX && (length ?? 0) <= SHORT_MAX) {
    const dataType = type === 'binary' ? DataType.BINARY : DataType.VARBINARY;
    return { info: { dataType, length: declared(length, size, SHORT_MAX) }, data: bytes };
  }
  if (size <= LONG_PARAM_MAX) {
    return {
      info: { dataType: DataType.LONGBINARY, length: declared(length, size, MAX_DECLARED_LENGTH) },
      data: bytes,
    };
  }
  return blob(BlobType.LONG_BINARY, bytes);
}

/** A BLOB parameter (02 §3.13): any size, and no class id. */
function blob(blobType: number, data: Uint8Array | null): Encoded {
  return { info: { dataType: DataType.BLOB, blobType, classId: '' }, data };
}

function char(type: 'char' | 'varchar'): TypeEncoder {
  return (value, resolved, ctx) => {
    if (value === null) {
      return (resolved.length ?? 0) <= SHORT_MAX
        ? shortChar(null, type, resolved.length)
        : longChar(null, resolved.length);
    }
    return charText(nonEmpty(toText(value, resolved.type)), type, resolved.length, ctx);
  };
}

function unicode(type: 'unichar' | 'univarchar'): TypeEncoder {
  return (value, resolved, ctx) => {
    const text = value === null ? null : nonEmpty(toText(value, resolved.type));
    return unicodeData(text, type, resolved.length, ctx);
  };
}

function binary(type: 'binary' | 'varbinary'): TypeEncoder {
  return (value, resolved) => {
    const bytes = value === null ? null : toBytes(value, resolved.type);
    return binaryData(bytes, type, resolved.length);
  };
}

/**
 * text, unitext and image: always a BLOB, which every path takes (TEXT is
 * refused in language commands, 02 §3.12). text is blob type 3 in the
 * server's charset, which the server takes as it is (LIVE); when the
 * driver can't put it in the server's charset, UTF-16, which the server
 * converts or refuses (2402) where it's stored (LIVE).
 */
const text: TypeEncoder = (value, type, ctx) => {
  if (value === null) return blob(BlobType.LONG_CHAR, null);
  const content = nonEmpty(toText(value, type.type));
  const server = serverBytes(content, ctx);
  return server === undefined
    ? blob(BlobType.UNICHAR, encodeUtf16(content, ctx.byteOrder))
    : blob(BlobType.LONG_CHAR, server);
};
const unitext: TypeEncoder = (value, type, ctx) =>
  blob(
    BlobType.UNICHAR,
    value === null ? null : encodeUtf16(nonEmpty(toText(value, type.type)), ctx.byteOrder),
  );
const image: TypeEncoder = (value, type) =>
  blob(BlobType.LONG_BINARY, value === null ? null : toBytes(value, type.type));

const ENCODERS: { readonly [K in ParamTypeName]: TypeEncoder } = {
  bit,
  tinyint: integer(DataType.INTN, 1, 0n, 255n),
  smallint: integer(DataType.INTN, 2, -(2n ** 15n), 2n ** 15n - 1n),
  int: integer(DataType.INTN, 4, -(2n ** 31n), 2n ** 31n - 1n),
  bigint: integer(DataType.INTN, 8, INT64_MIN, INT64_MAX),
  'unsigned smallint': integer(DataType.UINTN, 2, 0n, 2n ** 16n - 1n),
  'unsigned int': integer(DataType.UINTN, 4, 0n, 2n ** 32n - 1n),
  'unsigned bigint': integer(DataType.UINTN, 8, 0n, UINT64_MAX),
  real: float(4),
  float: float(8),
  numeric: exact(DataType.NUMN),
  decimal: exact(DataType.DECN),
  money: money(8),
  smallmoney: money(4),
  datetime,
  smalldatetime,
  date,
  time,
  bigdatetime,
  bigtime,
  char: char('char'),
  varchar: char('varchar'),
  unichar: unicode('unichar'),
  univarchar: unicode('univarchar'),
  text,
  unitext,
  binary: binary('binary'),
  varbinary: binary('varbinary'),
  image,
};

// Errors ----------------------------------------------------------------

function expected(value: unknown, type: string, what: string): AseError {
  return new AseError('EPARAM', `${describe(value)} can't be a ${type}: it takes ${what}`);
}

/** A value, briefly, for an error message: never all of a long string. */
function describe(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return value.length > 40
        ? `the string ${JSON.stringify(value.slice(0, 40))}...`
        : `the string ${JSON.stringify(value)}`;
    case 'number':
    case 'boolean':
      return String(value);
    case 'bigint':
      return `${value}n`;
    case 'symbol':
      return 'a symbol';
    case 'function':
      return 'a function';
    case 'undefined':
      return 'undefined';
    case 'object':
      if (value === null) return 'null';
      if (Array.isArray(value)) return 'an array';
      if (value instanceof Date) return 'a Date';
      if (value instanceof Uint8Array) return `${value.length} bytes`;
      return `an object (${Object.prototype.toString.call(value).slice(8, -1)})`;
  }
}
