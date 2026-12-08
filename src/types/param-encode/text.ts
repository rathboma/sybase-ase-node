// Strings and bytes as parameters (02 §3.9-3.13): the char, unichar and
// binary types, text, unitext and image, by their size and the charsets.

import type { Charset } from '../../charset/index.ts';
import { encodeUtf16 } from '../../charset/utf16.ts';
import { AseError } from '../../errors.ts';
import { DataType, MAX_DECLARED_LENGTH, UserType } from '../datatypes.ts';
import { BlobType } from '../lob.ts';
import {
  type Encoded,
  expected,
  type ParamContext,
  type TypeEncoder,
  type TypeEncoders,
} from './common.ts';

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

/**
 * A string with no type given (02 §3.16): VARCHAR up to 255 bytes, then
 * LONGCHAR up to 16 384 bytes in the server's charset, then a BLOB of blob
 * type 3, when the session's charset and the server's both hold it; else
 * UTF-16, which the server converts to whatever it's stored as (02 §5.3).
 * Also UTF-16 when the server would cut it at a U+0000 converting it.
 */
export function inferString(text: string, ctx: ParamContext): Encoded {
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

/** The string and binary types' encoders, by type. */
export const TEXT_ENCODERS: TypeEncoders<
  | 'char'
  | 'varchar'
  | 'unichar'
  | 'univarchar'
  | 'text'
  | 'unitext'
  | 'binary'
  | 'varbinary'
  | 'image'
> = {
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
