// The normalisation table of the differential tests: how a value of each
// type, as the driver decodes it (the default type options, D29) and as
// jConnect renders it (`ResultSet.getString()`, binary as hex), become one
// comparable string. Every entry says why the two differ. A difference
// none of these explains is a bug, in the driver or (rarely) in jConnect.
//
// NULL is compared as is: null on both sides, never normalised.

import type { AseTypeName, ColumnMetadata } from '../../src/index.ts';
import type { JdbcColumn } from './jconnect.ts';

export interface Normalisation {
  /** Our value (never null) as the comparable string. */
  readonly ours: (value: unknown, column: ColumnMetadata) => string;
  /** jConnect's rendering (never null) as the comparable string. */
  readonly theirs: (value: string, column: ColumnMetadata) => string;
  /** The intentional difference it removes, and why it is one. */
  readonly why: string;
}

function expectType<T>(value: unknown, check: (v: unknown) => v is T, what: string): T {
  if (!check(value)) throw new TypeError(`expected ${what}, got ${typeof value}: ${String(value)}`);
  return value;
}

const isNumber = (v: unknown): v is number => typeof v === 'number';
const isBigint = (v: unknown): v is bigint => typeof v === 'bigint';
const isString = (v: unknown): v is string => typeof v === 'string';
const isBoolean = (v: unknown): v is boolean => typeof v === 'boolean';
const isBuffer = (v: unknown): v is Buffer => Buffer.isBuffer(v);

/** A double as a string that keeps negative zero apart. */
function exactNumber(n: number): string {
  return Object.is(n, -0) ? '-0' : String(n);
}

/**
 * `java.math.BigDecimal.toString()` as plain digits with the same scale:
 * `0E-10` is `0.0000000000`, `1.23E-8` is `0.0000000123` (scale 10).
 */
export function plainDecimal(text: string): string {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:E([+-]?\d+))?$/.exec(text);
  if (match === null) throw new TypeError(`not a BigDecimal: ${text}`);
  const [, sign, whole = '', fraction = '', exponent = '0'] = match;
  const minus = sign === '-' ? '-' : '';
  const scale = fraction.length - Number(exponent);
  const digits = (whole + fraction).replace(/^0+(?=\d)/, '');
  if (scale <= 0) return `${minus}${digits}${'0'.repeat(-scale)}`;
  const padded = digits.padStart(scale + 1, '0');
  return `${minus}${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
}

/** A date and/or time with its fraction's trailing zeros (and an empty fraction) dropped. */
export function trimFraction(text: string): string {
  return text.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

const integer: Normalisation = {
  ours: (v) => String(expectType(v, isNumber, 'a number')),
  theirs: (s) => s,
  why: 'none: both print the decimal digits',
};

const bigint: Normalisation = {
  ours: (v) => expectType(v, isBigint, 'a bigint').toString(),
  theirs: (s) => s,
  why: 'none: a bigint (the default bigint mode) prints its digits as jConnect does',
};

const float: Normalisation = {
  ours: (v) => exactNumber(expectType(v, isNumber, 'a number')),
  theirs: (s) => exactNumber(Number(s)),
  why:
    "Java's Double.toString writes 1.0E7 and -2.25E100 where JavaScript writes 10000000 " +
    'and -2.25e+100: compared as the double each one reads as, -0 kept apart from 0. jConnect ' +
    'widens a real to a double before printing it (1.1 prints as 1.100000023841858), as the ' +
    'driver decodes it, so reals compare the same way',
};

const decimal: Normalisation = {
  ours: (v) => expectType(v, isString, 'a string'),
  theirs: plainDecimal,
  why:
    'jConnect prints a BigDecimal with an exponent when the scale is large for the value ' +
    '(numeric(38,10) zero is 0E-10, 0.0000000123 is 1.23E-8): written out in plain digits ' +
    'with the same scale, which is how the driver gives them (D29)',
};

const bit: Normalisation = {
  ours: (v) => (expectType(v, isBoolean, 'a boolean') ? '1' : '0'),
  theirs: (s) => s,
  why: 'jConnect prints a bit as 1 or 0; the driver gives a boolean',
};

const dateTime: Normalisation = {
  ours: (v) => trimFraction(expectType(v, isString, 'a string')),
  theirs: (s) => trimFraction(s.trim()),
  why:
    'jConnect prints a datetime or smalldatetime as java.sql.Timestamp does, its fraction cut ' +
    'after the last nonzero digit (03:04:00.0, 03:04:05.12), and a bigtime with a leading ' +
    'space; the driver gives the type’s digits (03:04:00, 03:04:05.120, 02 §4). Compared ' +
    'with trailing zeros dropped from both',
};

const text: Normalisation = {
  ours: (v) => expectType(v, isString, 'a string'),
  theirs: (s) => s,
  why: 'none: the same string',
};

/** Drops trailing blanks from a nullable char's value. */
const stripBlanks = (s: string, column: ColumnMetadata): string =>
  column.nullable ? s.replace(/ +$/, '') : s;

const char: Normalisation = {
  ours: (v, column) => stripBlanks(expectType(v, isString, 'a string'), column),
  theirs: stripBlanks,
  why:
    'jConnect asks the server to blank-pad nullable char(n), nchar(n) and unichar(n) values ' +
    '(response capability 34, NOSTRIPBLANKS); the driver leaves the capability off, so the ' +
    'server strips their trailing blanks (02 §3.9, §6), and an empty one is a single blank. ' +
    'Compared with trailing blanks dropped from both. NOT NULL ones come padded to both',
};

const binary: Normalisation = {
  ours: (v) => expectType(v, isBuffer, 'a Buffer').toString('hex'),
  theirs: (s) => s,
  why: 'the harness prints jConnect’s bytes as lowercase hex; the driver gives a Buffer',
};

/** The normalisation of each type a column of ours can have. */
export const NORMALISATIONS: Readonly<Partial<Record<AseTypeName, Normalisation>>> = {
  tinyint: integer,
  smallint: integer,
  int: integer,
  'unsigned smallint': integer,
  'unsigned int': integer,
  bigint,
  'unsigned bigint': bigint,
  real: float,
  float,
  numeric: decimal,
  decimal,
  money: decimal,
  smallmoney: decimal,
  bit,
  datetime: dateTime,
  smalldatetime: dateTime,
  date: dateTime,
  time: dateTime,
  bigdatetime: dateTime,
  bigtime: dateTime,
  char,
  varchar: text,
  unichar: char,
  univarchar: text,
  text,
  unitext: text,
  binary,
  varbinary: binary,
  image: binary,
};

/** What the type-name rules need to know of our session. */
export interface SessionFacts {
  /** `@@client_csexpansion`: our char lengths are bytes in the client charset (utf8). */
  readonly csExpansion: number;
}

export interface TypeNameRule {
  readonly applies: (column: ColumnMetadata, session: SessionFacts) => boolean;
  /** jConnect's name for such a column. */
  readonly name: string;
  readonly why: string;
}

/**
 * Where jConnect names a column's type otherwise than the driver, the
 * first rule that applies; every other column has the same name in both.
 */
export const TYPE_NAMES: readonly TypeNameRule[] = [
  {
    applies: (c) => c.type === 'float',
    name: 'double precision',
    why: 'jConnect names float by its synonym; systypes calls it float (02 §1)',
  },
  {
    applies: (c, session) => c.type === 'char' && (c.length ?? 0) / session.csExpansion > 255,
    name: 'varchar',
    why:
      'jConnect names a column that arrives as LONGCHAR varchar, whatever its usertype: in its ' +
      'iso_1 session, a char longer than 255 bytes. The driver names it by its usertype, char (D25)',
  },
  {
    applies: (c) => c.type === 'binary' && (c.length ?? 0) > 255,
    name: 'varbinary',
    why: 'likewise for a binary longer than 255 bytes, which arrives as LONGBINARY',
  },
  {
    applies: (c) => c.userType === 24 && c.nullable,
    name: 'varchar',
    why:
      'jConnect names a nullable nchar varchar (it arrives as VARCHAR); the driver names it by ' +
      'its usertype, char, as jConnect does a NOT NULL one',
  },
];

/** jConnect's name for the type of one of our columns. */
export function jdbcTypeName(column: ColumnMetadata, session: SessionFacts): string {
  return TYPE_NAMES.find((rule) => rule.applies(column, session))?.name ?? column.type;
}

/** Our value and jConnect's, each as its comparable string (or null). */
export function normalise(
  column: ColumnMetadata,
  ours: unknown,
  theirs: string | null,
): [ours: string | null, theirs: string | null] {
  const normalisation = NORMALISATIONS[column.type];
  if (normalisation === undefined) {
    throw new Error(`no normalisation for ${column.type}: add one to NORMALISATIONS`);
  }
  return [
    ours === null ? null : normalisation.ours(ours, column),
    theirs === null ? null : normalisation.theirs(theirs, column),
  ];
}

/**
 * The differences between one of our columns and jConnect's description
 * of it: name, type name, nullability, and precision and scale for the
 * exact numerics (jConnect gives the other types' display sizes there).
 */
export function columnDifferences(
  ours: ColumnMetadata,
  theirs: JdbcColumn,
  session: SessionFacts,
): string[] {
  const differences: string[] = [];
  const differ = (what: string, a: unknown, b: unknown): void => {
    if (a !== b) differences.push(`${what}: ours ${String(a)}, jConnect ${String(b)}`);
  };
  differ('name', ours.name, theirs.name);
  differ('type', jdbcTypeName(ours, session), theirs.type);
  differ('nullable', ours.nullable, theirs.nullable);
  if (ours.type === 'numeric' || ours.type === 'decimal') {
    differ('precision', ours.precision, theirs.precision);
    differ('scale', ours.scale, theirs.scale);
  }
  return differences;
}
