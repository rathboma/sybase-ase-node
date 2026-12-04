// Placeholders of a prepared statement (docs/protocol/03 §4.3, D47). ASE
// reads `?` in a prepared statement itself, as positional parameters, so
// unlike a query's (D28) the text keeps its `?`s; `:name`s are rewritten
// to `?`s, and an execution's values are put in their order.

import { AseError } from '../errors.ts';
import { isTypedParam } from '../types/param-types.ts';
import {
  MAX_PARAMETERS,
  type Params,
  position,
  replacePlaceholders,
  scanSql,
} from './placeholders.ts';

/** The text to prepare and how an execution's values map to its `?`s. */
export interface PreparedText {
  /** What follows `create proc <id> as `: `:name`s replaced by `?`. */
  readonly sql: string;
  /**
   * For `:name` placeholders: the name behind each `?`, in order (a name
   * used twice is two `?`s). `undefined` for `?` placeholders.
   */
  readonly names: readonly string[] | undefined;
  /** How many `?`s the text has. */
  readonly count: number;
}

/** A value for one `?`, as the encoder takes it: unnamed, labelled for errors. */
export interface PreparedValue {
  readonly label: string;
  readonly value: unknown;
}

/**
 * `sql` as a prepared statement's text: `?`s as they are, or `:name`s
 * rewritten to `?`s; placeholders inside string literals, quoted and
 * bracketed identifiers and comments aren't placeholders, as for a query.
 * Throws `EPARAM` for SQL that has both kinds, or more than 65 535.
 */
export function preparedText(sql: string): PreparedText {
  const scan = scanSql(sql);
  const named = scan.named[0];
  const positional = scan.positional[0];
  if (named !== undefined && positional !== undefined) {
    throw new AseError(
      'EPARAM',
      `the SQL has both a ? placeholder (${position(sql, positional.start)}) and a :${named.name} placeholder (${position(sql, named.start)}): use one kind`,
    );
  }
  const count = scan.named.length + scan.positional.length;
  if (count > MAX_PARAMETERS) {
    throw new AseError(
      'EPARAM',
      `${count} parameters is too many: a request carries at most ${MAX_PARAMETERS}`,
    );
  }
  if (named === undefined) return { sql, names: undefined, count };
  const names = scan.named.map((placeholder) => placeholder.name as string);
  return {
    sql: replacePlaceholders(
      sql,
      scan.named,
      names.map(() => '?'),
    ),
    names,
    count,
  };
}

/**
 * An execution's values for `text`'s `?`s, in order: an array for `?`
 * placeholders, as many values as there are `?`s, or an object for
 * `:name` ones, with a value for each name and no other keys. No values
 * at all is the same as none for a statement without placeholders. An
 * output parameter is `EPARAM` (a prepared statement returns none), and
 * so is any mismatch; `TypeError` for values that are neither an array
 * nor a plain object.
 */
export function bindPrepared(text: PreparedText, params: Params | undefined): PreparedValue[] {
  const { names, count } = text;
  let values: PreparedValue[];
  if (params === undefined) {
    if (count > 0) {
      throw new AseError(
        'EPARAM',
        `the statement has ${plural(count, 'placeholder')} but no values were given`,
      );
    }
    return [];
  }
  if (Array.isArray(params)) {
    if (names !== undefined) {
      throw new AseError(
        'EPARAM',
        `the statement's placeholders are named (:${names[0]}): pass the values as an object`,
      );
    }
    if (params.length !== count) {
      throw new AseError(
        'EPARAM',
        `the statement has ${plural(count, '? placeholder')} but ${plural(params.length, 'value')} ${params.length === 1 ? 'was' : 'were'} given`,
      );
    }
    values = Array.from(params, (value: unknown, k) => ({ label: `?${k + 1}`, value }));
  } else if (isPlainObject(params)) {
    const object = params as Readonly<Record<string, unknown>>;
    const keys = Object.keys(object);
    if (names === undefined) {
      if (count === 0 && keys.length === 0) return [];
      throw new AseError(
        'EPARAM',
        count === 0
          ? `the statement has no placeholders, but values were given`
          : `the statement's placeholders are ? placeholders: pass the values as an array`,
      );
    }
    const used = new Set(names);
    const missing = [...used].filter((name) => !Object.hasOwn(object, name));
    const unused = keys.filter((key) => !used.has(key));
    const problems: string[] = [];
    if (missing.length > 0) problems.push(`no value for ${missing.map((n) => `:${n}`).join(', ')}`);
    if (unused.length > 0) {
      problems.push(`the statement has no ${unused.map((k) => `:${k}`).join(', ')}`);
    }
    if (problems.length > 0) throw new AseError('EPARAM', problems.join('; '));
    // Each value read once, whatever the number of `?`s it fills.
    const byName = new Map([...used].map((name) => [name, object[name]]));
    values = names.map((name) => ({ label: `:${name}`, value: byName.get(name) }));
  } else {
    throw new TypeError(
      'params must be an array (for ? placeholders) or a plain object (for :name placeholders)',
    );
  }
  for (const { label, value } of values) {
    if (isTypedParam(value) && value.output !== undefined && value.output !== false) {
      throw new AseError(
        'EPARAM',
        `parameter ${label}: output parameters are for callProcedure(); a prepared statement returns none`,
      );
    }
  }
  return values;
}

/** An object literal or `Object.create(null)`, from this realm or another (`vm`, an iframe). */
function isPlainObject(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
