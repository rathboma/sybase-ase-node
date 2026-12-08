// Rows of parameters for a batched language command (docs/protocol/03
// §2.1, `executeMany()`): one PARAMFMT describes every PARAMS row after
// it, so each parameter gets one format wide enough for all its rows'
// values, and every value is encoded to that format. The encoder picks a
// value's format by the value (an int32 as INTN(4), a bigger one as
// INTN(8), a short string as VARCHAR, a long one as LONGCHAR or BLOB...),
// and a row's data read under another row's format desyncs PARAMS without
// a word from the server (PLAN M9). Formats are widened only where every
// value keeps its meaning; otherwise the rows are refused (`EPARAM`) and
// the caller types the parameter.

import { AseError } from '../errors.ts';
import { type ParamFormat, ParamStatus } from '../protocol/tokens/paramfmt.ts';
import { DataType, type TypeInfo, UserType } from './datatypes.ts';
import { BlobType } from './lob.ts';
import { MAX_PRECISION } from './numeric.ts';
import {
  type Encoded,
  encodeTyped,
  encodeValue,
  frameParam,
  LONG_PARAM_MAX,
  type ParamContext,
  type ParamInput,
} from './param-encoder.ts';
import { isTypedParam, type ResolvedType } from './param-types.ts';

/** The rows, encoded: one format per parameter, and each row's PARAMS data. */
export interface EncodedRows {
  readonly formats: readonly ParamFormat[];
  /** Each row's values as PARAMS carries them, without the PARAMS token byte. */
  readonly rows: readonly Buffer[];
  /**
   * By row, the parameters (by index) that are a NULL numeric or decimal.
   * ASE 16.0 SP03 ends the session when the first row of a batched request
   * has one (a stack trace in `comnb_numtonum`, LIVE): see `packBatch`.
   */
  readonly nullNumeric: readonly (readonly number[])[];
}

/**
 * Encodes `rows`, each the same parameters in the same order (the same
 * names), to one format per parameter (see the top of this file). Errors
 * name the row, counted from `firstRow`, and the parameter by its label.
 * `EPARAM` for a value its format can't hold, an output parameter (a
 * language command returns none), or a parameter whose values have no
 * common format: a string in one row and a number in another, say.
 */
export function encodeParamRows(
  rows: readonly (readonly ParamInput[])[],
  ctx: ParamContext,
  firstRow = 0,
): EncodedRows {
  const first = rows[0];
  if (first === undefined) return { formats: [], rows: [], nullNumeric: [] };
  const columns: Encoded[][] = first.map(() => []);
  for (const [r, row] of rows.entries()) {
    for (const [j, param] of row.entries()) {
      const { encoded, output } = labelled(firstRow + r, param, () =>
        encodeValue(param.value, ctx),
      );
      if (output) {
        throw paramError(
          firstRow + r,
          param,
          'output parameters are for callProcedure(); a batch returns none',
        );
      }
      (columns[j] as Encoded[]).push(encoded);
    }
  }
  const formats: ParamFormat[] = [];
  const data: Buffer[][] = rows.map(() => []);
  const nullNumeric: number[][] = rows.map(() => []);
  for (const [j, column] of columns.entries()) {
    const params = rows.map((row) => row[j] as ParamInput);
    refuseBlob(params, column, firstRow);
    const unified = unify(params, column, ctx, firstRow);
    refuseBlob(params, unified, firstRow);
    let format: ParamFormat | undefined;
    let nullable = false;
    for (const [r, encoded] of unified.entries()) {
      const param = params[r] as ParamInput;
      const framed = labelled(firstRow + r, param, () =>
        frameParam(param.name, encoded, false, ctx),
      );
      format ??= framed.format;
      if (encoded.data === null) {
        nullable = true;
        if (NUMERIC.has(encoded.info.dataType)) (nullNumeric[r] as number[]).push(j);
      }
      (data[r] as Buffer[]).push(framed.data);
    }
    const status = (format as ParamFormat).status & ~ParamStatus.NULL_ALLOWED;
    formats.push({
      ...(format as ParamFormat),
      status: nullable ? status | ParamStatus.NULL_ALLOWED : status,
    });
  }
  return { formats, rows: data.map((values) => Buffer.concat(values)), nullNumeric };
}

const NUMERIC: ReadonlySet<number> = new Set([DataType.NUMN, DataType.DECN]);

/**
 * Throws `EPARAM` for a BLOB in the column: ASE runs the first row of a
 * batch with a BLOB parameter, then aborts the batch with error 16817
 * "A query plan cannot be generated for DML command executed with
 * homogeneous batch parameters" (LIVE, 16.0 and 15.7).
 */
function refuseBlob(
  params: readonly ParamInput[],
  column: readonly Encoded[],
  firstRow: number,
): void {
  const r = column.findIndex(({ info }) => info.dataType === DataType.BLOB);
  if (r === -1) return;
  throw paramError(
    firstRow + r,
    params[r] as ParamInput,
    `it would be sent as a BLOB (a string or binary over ${LONG_PARAM_MAX} bytes, or a text, unitext or image), which ASE can't take in a batch: it runs the first row, then aborts the batch (error 16817). Insert such rows with query()`,
  );
}

/** Runs `encode`, an `AseError` from it naming the row and the parameter. */
function labelled<T>(row: number, param: ParamInput, encode: () => T): T {
  try {
    return encode();
  } catch (error) {
    if (!(error instanceof AseError)) throw error;
    throw new AseError(error.code, `row ${row}, parameter ${labelOf(param)}: ${error.message}`, {
      cause: error,
    });
  }
}

function labelOf(param: ParamInput): string {
  return param.label ?? param.name;
}

function paramError(row: number, param: ParamInput, message: string): AseError {
  return new AseError('EPARAM', `row ${row}, parameter ${labelOf(param)}: ${message}`);
}

/** A NULL with no type given: it takes whatever format the parameter's other rows have. */
function isUntypedNull(value: unknown): boolean {
  return value === null || value === undefined;
}

/** The value inside a typed parameter, or the value itself. */
function rawValue(value: unknown): unknown {
  return isTypedParam(value) ? (value.value ?? null) : value;
}

/** What makes two formats the same, as PARAMS reads data by it. */
function shapeOf({ info, userType = 0 }: Encoded): string {
  const { dataType, length, precision, scale, blobType } = info;
  return `${dataType}/${length}/${precision}/${scale}/${blobType}/${userType}`;
}

/**
 * The column's values, each in one format: the values' own when they
 * agree, else a wider one (see {@link widen}). Untyped NULLs take that
 * format; a BIT column with one becomes INTN(1), as BIT has no NULL.
 */
function unify(
  params: readonly ParamInput[],
  column: readonly Encoded[],
  ctx: ParamContext,
  firstRow: number,
): Encoded[] {
  const typed = column.flatMap((encoded, r) =>
    isUntypedNull(params[r]?.value) ? [] : [{ r, encoded }],
  );
  const head = typed[0];
  // Nothing but untyped NULLs: they all have the same format already.
  if (head === undefined) return [...column];
  let values: Encoded[] = [...column];
  const shape = shapeOf(head.encoded);
  if (typed.some(({ encoded }) => shapeOf(encoded) !== shape)) {
    values = widen(params, column, ctx, firstRow);
  }
  const target = values[head.r] as Encoded;
  const hasUntypedNull = typed.length < column.length;
  if (hasUntypedNull && target.info.dataType === DataType.BIT) {
    return reencode(params, column, { type: 'tinyint' }, ctx, firstRow);
  }
  if (!hasUntypedNull) return values;
  const nullValue: Encoded = { info: target.info, userType: target.userType ?? 0, data: null };
  return values.map((encoded, r) => (isUntypedNull(params[r]?.value) ? nullValue : encoded));
}

type Family =
  | 'integer'
  | 'float'
  | 'exact'
  | 'money'
  | 'datetime'
  | 'char'
  | 'unichar'
  | 'binary'
  | 'other';

function familyOf({ info, userType = 0 }: Encoded): Family {
  switch (info.dataType) {
    case DataType.INTN:
    case DataType.UINTN:
    case DataType.BIT:
      return 'integer';
    case DataType.FLTN:
      return 'float';
    case DataType.NUMN:
    case DataType.DECN:
      return 'exact';
    case DataType.MONEYN:
      return 'money';
    case DataType.DATETIMN:
      return 'datetime';
    case DataType.CHAR:
    case DataType.VARCHAR:
    case DataType.LONGCHAR:
      return 'char';
    case DataType.BINARY:
    case DataType.VARBINARY:
      return 'binary';
    case DataType.LONGBINARY:
      return userType === UserType.UNICHAR || userType === UserType.UNIVARCHAR
        ? 'unichar'
        : 'binary';
    case DataType.BLOB:
      if (info.blobType === BlobType.LONG_CHAR) return 'char';
      if (info.blobType === BlobType.UNICHAR) return 'unichar';
      if (info.blobType === BlobType.LONG_BINARY) return 'binary';
      return 'other';
    default:
      return 'other';
  }
}

/** How a value is sent, for messages: `INTN(4)`, `VARCHAR`, `BLOB 3`. */
function describeFormat({ info, userType = 0 }: Encoded): string {
  const name =
    Object.entries(DataType).find(([, code]) => code === info.dataType)?.[0] ??
    `datatype 0x${info.dataType.toString(16)}`;
  switch (info.dataType) {
    case DataType.INTN:
    case DataType.UINTN:
    case DataType.FLTN:
    case DataType.MONEYN:
    case DataType.DATETIMN:
      return `${name}(${info.length})`;
    case DataType.NUMN:
    case DataType.DECN:
      return `${name}(${info.precision}, ${info.scale})`;
    case DataType.BLOB:
      return `BLOB ${info.blobType}`;
    case DataType.LONGBINARY:
      return userType === 0 ? name : `${name} usertype ${userType}`;
    default:
      return name;
  }
}

/**
 * One format for values whose own formats differ, every value encoded to
 * it, or `EPARAM` when there's none that keeps them all:
 *
 * | Values | Sent as |
 * |---|---|
 * | integers (and booleans) of several sizes | the smallest integer type that holds every size; NUMN(20, 0) for signed and unsigned 64-bit |
 * | integers and floats, none of them typed | FLTN(8), if each integer is exact as a double |
 * | integers and integers too big for 64 bits (NUMN(p, 0)), none of those typed | NUMN with the most digits |
 * | money and smallmoney | MONEYN(8): both keep 4 decimals |
 * | strings | VARCHAR at the longest length, else LONGCHAR; UTF-16 (LONGBINARY usertype 35) if any one is |
 * | binaries | VARBINARY at the longest length, else LONGBINARY |
 *
 * Every value keeps the value it would have had on its own: no other mix
 * is widened. A typed float, numeric or date is rounded to its type when
 * encoded (a real to single precision, a numeric to its scale, a
 * smalldatetime to the minute), so re-encoding it to a wider type would
 * send a value `query()` wouldn't; a float next to a numeric would reach
 * the column as a numeric of the float's own decimals, which ASE refuses
 * for a narrower column (3624, truncation) where it would round a float.
 *
 * A BLOB (a string or binary over 16 384 bytes), which a batch can't
 * carry, is left for {@link refuseBlob}.
 */
function widen(
  params: readonly ParamInput[],
  column: readonly Encoded[],
  ctx: ParamContext,
  firstRow: number,
): Encoded[] {
  const rows = column.flatMap((encoded, r) =>
    isUntypedNull(params[r]?.value) ? [] : [{ r, encoded, family: familyOf(encoded) }],
  );
  const families = new Set(rows.map((row) => row.family));
  const has = (...names: Family[]): boolean => names.some((name) => families.has(name));
  const only = (...names: Family[]): boolean => [...families].every((f) => names.includes(f));
  let values: Encoded[] | undefined;
  // Typed values of these kinds are rounded to their type: they are not re-encoded.
  const pinned = rows.some(
    ({ r, family }) => (family === 'float' || family === 'exact') && isTypedParam(params[r]?.value),
  );
  if (only('integer')) {
    values = reencode(params, column, integerType(rows.map((row) => row.encoded)), ctx, firstRow);
  } else if (only('integer', 'float') && !pinned) {
    values = reencode(params, column, { type: 'float' }, ctx, firstRow, exactAsDouble);
  } else if (
    only('integer', 'exact') &&
    !pinned &&
    rows.every(({ encoded }) => (encoded.info.scale ?? 0) === 0)
  ) {
    values = reencode(params, column, exactType(rows.map((row) => row.encoded)), ctx, firstRow);
  } else if (only('money')) {
    values = reencode(params, column, { type: 'money' }, ctx, firstRow);
  } else if (only('char')) {
    values = widenChar(column);
  } else if (only('char', 'unichar') && has('unichar')) {
    values = widenUnichar(params, column, ctx, firstRow);
  } else if (only('binary')) {
    values = widenBinary(column);
  }
  const head = rows[0];
  if (values !== undefined && head !== undefined) {
    const shape = shapeOf(values[head.r] as Encoded);
    const odd = rows.find(({ r }) => shapeOf(values[r] as Encoded) !== shape);
    if (odd === undefined) return values;
  }
  // Name the first row of another kind than the first row's, else of another format.
  const other =
    rows.find(({ family }) => family !== head?.family) ??
    rows.find(({ encoded }) => shapeOf(encoded) !== shapeOf(head?.encoded as Encoded));
  const param = params[other?.r ?? 0] as ParamInput;
  throw new AseError(
    'EPARAM',
    `parameter ${labelOf(param)}: row ${firstRow + (head?.r ?? 0)} sends it as ${describeFormat(head?.encoded as Encoded)} and row ${firstRow + (other?.r ?? 0)} as ${describeFormat(other?.encoded as Encoded)}, and one format describes every row: give the parameter a type ({ type: sql.VarChar, value }, say), the same in every row`,
  );
}

/**
 * Every value of the column, untyped NULLs included, encoded as `type`.
 * `check` vets a value before it's encoded (it may throw).
 */
function reencode(
  params: readonly ParamInput[],
  column: readonly Encoded[],
  type: ResolvedType,
  ctx: ParamContext,
  firstRow: number,
  check?: (value: unknown) => void,
): Encoded[] {
  return column.map((_, r) => {
    const param = params[r] as ParamInput;
    return labelled(firstRow + r, param, () => {
      let value = rawValue(param.value);
      // A boolean is an integer here: BIT joins INTN.
      if (typeof value === 'boolean') value = value ? 1 : 0;
      check?.(value);
      return encodeTyped(value, type, ctx);
    });
  });
}

/** Integers beyond ±2^53 aren't exact as a double. */
function exactAsDouble(value: unknown): void {
  const big =
    typeof value === 'bigint'
      ? value
      : typeof value === 'string' && /^[+-]?\d+$/.test(value)
        ? BigInt(value)
        : undefined;
  if (big !== undefined && (big > 2n ** 53n || big < -(2n ** 53n))) {
    throw new AseError(
      'EPARAM',
      `${value} isn't exact as a float, which other rows' values make this parameter: give it a type ({ type: sql.Numeric(20, 0), value }, say)`,
    );
  }
}

/** The range each integer format holds, as [min, max]. */
function integerRange({ info }: Encoded): readonly [bigint, bigint] {
  const bits = BigInt((info.length ?? 1) * 8);
  if (info.dataType === DataType.BIT) return [0n, 1n];
  // INTN(1) is unsigned (02 §3.2), as UINTN is.
  if (info.dataType === DataType.UINTN || info.length === 1) return [0n, 2n ** bits - 1n];
  return [-(2n ** (bits - 1n)), 2n ** (bits - 1n) - 1n];
}

const INTEGER_TYPES: readonly [ResolvedType['type'], bigint, bigint][] = [
  ['tinyint', 0n, 255n],
  ['smallint', -(2n ** 15n), 2n ** 15n - 1n],
  ['int', -(2n ** 31n), 2n ** 31n - 1n],
  ['bigint', -(2n ** 63n), 2n ** 63n - 1n],
  ['unsigned bigint', 0n, 2n ** 64n - 1n],
];

/** The smallest integer type that holds every format's range: NUMN(20, 0) past them all. */
function integerType(formats: readonly Encoded[]): ResolvedType {
  let min = 0n;
  let max = 0n;
  for (const format of formats) {
    const [lo, hi] = integerRange(format);
    if (lo < min) min = lo;
    if (hi > max) max = hi;
  }
  const fits = INTEGER_TYPES.find(([, lo, hi]) => lo <= min && max <= hi);
  return fits === undefined ? { type: 'numeric', precision: 20, scale: 0 } : { type: fits[0] };
}

/** Digits enough for every format (all of scale 0), integers counting their range's digits. */
function exactType(formats: readonly Encoded[]): ResolvedType {
  let digits = 1;
  for (const format of formats) {
    const { info } = format;
    if (info.dataType === DataType.NUMN || info.dataType === DataType.DECN) {
      digits = Math.max(digits, info.precision ?? MAX_PRECISION);
    } else {
      const [lo, hi] = integerRange(format);
      const widest = -lo > hi ? -lo : hi;
      digits = Math.max(digits, widest.toString().length);
    }
  }
  return { type: 'numeric', precision: Math.min(MAX_PRECISION, digits), scale: 0 };
}

/** BLOB, after LONGCHAR and LONGBINARY, after the short types: how far a string or binary format has grown. */
function level({ info }: Encoded): number {
  switch (info.dataType) {
    case DataType.BLOB:
      return 2;
    case DataType.LONGCHAR:
    case DataType.LONGBINARY:
      return 1;
    default:
      return 0;
  }
}

function maxLength(column: readonly Encoded[]): number {
  return Math.max(0, ...column.map(({ info }) => info.length ?? 0));
}

/**
 * Strings in the session charset (02 §3.9): CHAR and VARCHAR at the
 * longest length, then LONGCHAR, whose data are the same bytes.
 */
function widenChar(column: readonly Encoded[]): Encoded[] {
  const top = Math.max(...column.map(level));
  // A BLOB, which a batch can't carry: refused by the caller.
  if (top === 2) return [...column];
  const length = maxLength(column);
  const dataType =
    top === 1
      ? DataType.LONGCHAR
      : column.some(({ info }) => info.dataType === DataType.VARCHAR)
        ? DataType.VARCHAR
        : DataType.CHAR;
  return column.map(({ data }) => ({ info: { dataType, length }, data }));
}

/**
 * Strings, some of them UTF-16 (02 §3.11): every one as UTF-16, LONGBINARY
 * usertype 35 (34 when all were unichar) at the longest length.
 */
function widenUnichar(
  params: readonly ParamInput[],
  column: readonly Encoded[],
  ctx: ParamContext,
  firstRow: number,
): Encoded[] {
  // A BLOB, which a batch can't carry: refused by the caller.
  if (column.some((encoded) => level(encoded) === 2)) return [...column];
  const values = column.map((encoded, r) => {
    if (familyOf(encoded) === 'unichar' || isUntypedNull(params[r]?.value)) return encoded;
    const param = params[r] as ParamInput;
    return labelled(firstRow + r, param, () =>
      encodeTyped(rawValue(param.value), { type: 'univarchar' }, ctx),
    );
  });
  if (values.some((encoded) => level(encoded) === 2)) return values;
  const length = maxLength(values);
  const allUnichar = values.every(({ userType }) => userType === UserType.UNICHAR);
  const userType = allUnichar ? UserType.UNICHAR : UserType.UNIVARCHAR;
  return values.map(({ data }) => ({
    info: { dataType: DataType.LONGBINARY, length },
    userType,
    data,
  }));
}

/** Bytes: BINARY and VARBINARY at the longest length, then LONGBINARY, all the same bytes. */
function widenBinary(column: readonly Encoded[]): Encoded[] {
  const top = Math.max(...column.map(level));
  // A BLOB, which a batch can't carry: refused by the caller.
  if (top === 2) return [...column];
  const length = maxLength(column);
  const dataType =
    top === 1
      ? DataType.LONGBINARY
      : column.some(({ info }) => info.dataType === DataType.VARBINARY)
        ? DataType.VARBINARY
        : DataType.BINARY;
  const info: TypeInfo = { dataType, length };
  return column.map(({ data }) => ({ info, data }));
}
