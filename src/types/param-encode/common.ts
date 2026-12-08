// What the parameter encoders share (../param-encoder.ts): what they need
// of the session, what they produce, and how they word an error.

import type { Charset } from '../../charset/index.ts';
import { AseError } from '../../errors.ts';
import type { ByteOrder } from '../../protocol/bytes/byte-reader.ts';
import type { TypeInfo } from '../datatypes.ts';
import type { ParamTypeName, ResolvedType } from '../param-types.ts';
import type { TimeZoneMode } from '../type-options.ts';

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
   * What the server can read (01 §5, 02 §6), or `undefined` to assume it
   * reads everything. One field, so a context that knows what was granted
   * also checks it.
   */
  readonly capabilities?: ServerCapabilities | undefined;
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

/** What the server can read, as the session knows it (src/session/encode.ts). */
export interface ServerCapabilities {
  /**
   * The request capabilities the server granted. They decide how a Date
   * goes: BIGDATETIMEN, or DATETIMN(8) where the server didn't grant
   * BIGDATETIME (02 §6).
   */
  readonly granted: ReadonlySet<number>;
  /**
   * Vets each parameter's format before it's framed, throwing an
   * `AseError` (`EPARAM`) for one the server can't read: one whose type
   * needs a request capability it didn't grant.
   */
  checkFormat(info: TypeInfo, userType: number): void;
}

/** A type and data to send: the encoder's result before it's framed. */
export interface Encoded {
  readonly info: TypeInfo;
  readonly userType?: number;
  /** The value's data, without its length prefix; `null` for NULL. */
  readonly data: Uint8Array | null;
}

/** Encodes a value as one parameter type: the value is never `undefined` (it is `null`). */
export type TypeEncoder = (value: unknown, type: ResolvedType, ctx: ParamContext) => Encoded;

/** The encoders of some parameter types, by type. */
export type TypeEncoders<K extends ParamTypeName> = { readonly [T in K]: TypeEncoder };

/**
 * Runs `encode`, an `AseError` from it re-thrown with `prefix` in front of
 * its message (`parameter @id`, `row 3, parameter ?2`), its code kept and
 * it as the cause. Other errors pass as they are.
 */
export function withPrefix<T>(prefix: string, encode: () => T): T {
  try {
    return encode();
  } catch (error) {
    if (!(error instanceof AseError)) throw error;
    throw new AseError(error.code, `${prefix}: ${error.message}`, { cause: error });
  }
}

/** `EPARAM`: `value` isn't something `type` takes. */
export function expected(value: unknown, type: string, what: string): AseError {
  return new AseError('EPARAM', `${describeValue(value)} can't be a ${type}: it takes ${what}`);
}

/** A value, briefly, for an error message: never all of a long string. */
export function describeValue(value: unknown): string {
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
