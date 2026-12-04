// Placeholders in user SQL (`?` positional, `:name` named) rewritten to the
// parameter names ASE wants (`@p1`...`@pN`), without touching string
// literals, quoted or bracketed identifiers, or comments
// (docs/protocol/03-commands-and-tokens.md §2.2, D28, D36).
//
// ASE reads parameters of a language command as variables of the batch,
// named as in PARAMFMT: each needs its `@`, must be referenced in the text,
// and `?` means nothing to it (03 §2.2, LIVE). So the driver rewrites the
// text and names the parameters itself.

import { AseError } from '../errors.ts';
import { MAX_PARAMETERS } from '../protocol/tokens/paramfmt.ts';

export { MAX_PARAMETERS };

/**
 * Values for a statement's placeholders: an array for `?` placeholders, in
 * order, or an object for `:name` placeholders, by name.
 */
export type Params = readonly unknown[] | Readonly<Record<string, unknown>>;

/** A parameter of the rewritten SQL: its name in the text and its value. */
export interface BoundParameter {
  /** `@p1`, `@p2`... (another prefix when the SQL has variables by those names). */
  readonly name: string;
  /** Where the value came from, for messages: its index in the array, or its key. */
  readonly key: number | string;
  readonly value: unknown;
}

/** SQL as ASE takes it: placeholders replaced by parameter names. */
export interface BoundStatement {
  readonly sql: string;
  /** In the order of their first reference in `sql`. */
  readonly params: readonly BoundParameter[];
}

/** A part of the text that isn't code: placeholders there aren't placeholders. */
export type SkippedKind =
  | 'string literal'
  | 'quoted identifier or string'
  | 'bracketed identifier'
  | 'line comment'
  | 'block comment';

export interface SkippedSpan {
  readonly kind: SkippedKind;
  readonly start: number;
  /** Exclusive. The end of the text when it never closes. */
  readonly end: number;
  readonly closed: boolean;
}

/** A `?`, or a `:name` with its name. */
export interface Placeholder {
  readonly start: number;
  /** Exclusive. */
  readonly end: number;
  /** For `:name`; `undefined` for `?`. */
  readonly name: string | undefined;
}

/** What {@link scanSql} finds in a text. */
export interface SqlScan {
  /** Every `?` in code, in order. */
  readonly positional: readonly Placeholder[];
  /** Every `:name` in code, in order. */
  readonly named: readonly Placeholder[];
  /** The variables (`@x`, `@@x`) the code mentions, lowercased. */
  readonly variables: ReadonlySet<string>;
  /** String literals, quoted and bracketed identifiers, and comments, in order. */
  readonly skipped: readonly SkippedSpan[];
}

const QUOTE = 0x27; // '
const DOUBLE_QUOTE = 0x22; // "
const OPEN_BRACKET = 0x5b; // [
const CLOSE_BRACKET = 0x5d; // ]
const DASH = 0x2d; // -
const SLASH = 0x2f; // /
const STAR = 0x2a; // *
const QUESTION = 0x3f; // ?
const COLON = 0x3a; // :
const AT = 0x40; // @
const NEWLINE = 0x0a; // \n

/**
 * A code unit that can be part of an ASE identifier or variable name:
 * ASCII letters and digits, `_`, `@`, `#`, `$`, and anything outside ASCII
 * (letters of the server charset; erring wide only adds a space somewhere).
 */
function isWordChar(code: number): boolean {
  return (
    (code >= 0x61 && code <= 0x7a) || // a-z
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x30 && code <= 0x39) || // 0-9
    code === 0x5f || // _
    code === AT ||
    code === 0x23 || // #
    code === 0x24 || // $
    code >= 0x80
  );
}

/** A placeholder name after `:`: a letter or `_`, then letters, digits and `_` (Unicode too). */
const NAME = /[\p{ID_Start}_]\p{ID_Continue}*/uy;
const WHOLE_NAME = /^[\p{ID_Start}_]\p{ID_Continue}*$/u;

/**
 * Finds the placeholders, variables, literals, quoted identifiers and
 * comments of an ASE batch, as ASE 16.0 reads them (LIVE, 03 §2.2):
 *
 * - `'...'` is a string, `''` inside it a quote; a backslash escapes nothing.
 * - `"..."` is a string or, with `quoted_identifier` on, an identifier;
 *   `""` inside it is a double quote. Either way it isn't code.
 * - `[...]` is an identifier, `]]` inside it a bracket.
 * - `--` starts a comment wherever it is (`1--2` is `1`), up to the next
 *   `\n` (a `\r` alone doesn't end it).
 * - `/* ... *\/` comments nest. Quotes inside them mean nothing, so a `*\/`
 *   inside quotes inside a comment still ends it.
 * - `?` is a positional placeholder.
 * - `:name` is a named placeholder unless the `:` follows a word character
 *   or another `:` (`lbl:select 1` is a label, `a::b` nothing).
 */
export function scanSql(text: string): SqlScan {
  const positional: Placeholder[] = [];
  const named: Placeholder[] = [];
  const variables = new Set<string>();
  const skipped: SkippedSpan[] = [];
  const length = text.length;
  let i = 0;
  while (i < length) {
    const code = text.charCodeAt(i);
    switch (code) {
      case QUOTE:
      case DOUBLE_QUOTE:
      case OPEN_BRACKET: {
        const close = code === OPEN_BRACKET ? CLOSE_BRACKET : code;
        const kind: SkippedKind =
          code === QUOTE
            ? 'string literal'
            : code === DOUBLE_QUOTE
              ? 'quoted identifier or string'
              : 'bracketed identifier';
        let j = i + 1;
        let closed = false;
        while (j < length) {
          if (text.charCodeAt(j) === close) {
            if (text.charCodeAt(j + 1) === close) {
              j += 2;
              continue;
            }
            j += 1;
            closed = true;
            break;
          }
          j += 1;
        }
        skipped.push({ kind, start: i, end: j, closed });
        i = j;
        break;
      }
      case DASH: {
        if (text.charCodeAt(i + 1) !== DASH) {
          i += 1;
          break;
        }
        const newline = text.indexOf('\n', i + 2);
        const end = newline === -1 ? length : newline;
        // A line comment needs no closing: the end of the text ends it too.
        skipped.push({ kind: 'line comment', start: i, end, closed: true });
        i = end;
        break;
      }
      case SLASH: {
        if (text.charCodeAt(i + 1) !== STAR) {
          i += 1;
          break;
        }
        let depth = 1;
        let j = i + 2;
        while (j < length && depth > 0) {
          const c = text.charCodeAt(j);
          if (c === SLASH && text.charCodeAt(j + 1) === STAR) {
            depth += 1;
            j += 2;
          } else if (c === STAR && text.charCodeAt(j + 1) === SLASH) {
            depth -= 1;
            j += 2;
          } else {
            j += 1;
          }
        }
        skipped.push({ kind: 'block comment', start: i, end: j, closed: depth === 0 });
        i = j;
        break;
      }
      case QUESTION:
        positional.push({ start: i, end: i + 1, name: undefined });
        i += 1;
        break;
      case COLON: {
        const before = i > 0 ? text.charCodeAt(i - 1) : NEWLINE;
        if (isWordChar(before) || before === COLON) {
          i += 1;
          break;
        }
        NAME.lastIndex = i + 1;
        const match = NAME.exec(text);
        if (match === null) {
          i += 1;
          break;
        }
        const end = i + 1 + match[0].length;
        named.push({ start: i, end, name: match[0] });
        i = end;
        break;
      }
      case AT: {
        let j = i + 1;
        while (j < length && isWordChar(text.charCodeAt(j))) j += 1;
        variables.add(text.slice(i, j).toLowerCase());
        i = j;
        break;
      }
      default:
        i += 1;
    }
  }
  return { positional, named, variables, skipped };
}

/**
 * Rewrites `sql`'s placeholders to parameter names and pairs each name with
 * its value, checking that they match:
 *
 * - With an array, each `?` becomes the next parameter, `@p1` first; there
 *   must be as many values as `?`s, and a `:name` is an error (ASE takes
 *   none, LIVE).
 * - With an object, each `:name` becomes the parameter for `params[name]`,
 *   one parameter per name however often it appears, numbered by first
 *   appearance. Every name the SQL uses needs a value and every value must
 *   be used (ASE rejects a batch with a parameter it doesn't reference), and
 *   a `?` is an error.
 *
 * Placeholders inside string literals, quoted and bracketed identifiers and
 * comments aren't placeholders ({@link scanSql}); nothing outside the
 * placeholders changes. A placeholder written against a word (`select?`)
 * gets a space so the name doesn't run into it. When the SQL has variables
 * named like the parameters (`declare @p1 int`), the parameters take
 * another prefix (`@p_1`...). Mismatches are `EPARAM` errors; `params` must
 * be an array or a plain object (else `TypeError`). The values themselves
 * aren't looked at.
 */
export function bindParameters(sql: string, params: Params): BoundStatement {
  return parameterBinder(sql)(params);
}

/**
 * {@link bindParameters} for many sets of values for the same SQL: scans
 * it once, and binds each set as `bindParameters` would.
 */
export function parameterBinder(sql: string): (params: Params) => BoundStatement {
  const scan = scanSql(sql);
  return (params) => {
    if (Array.isArray(params)) return bindPositional(sql, scan, params);
    if (!isPlainObject(params)) {
      throw new TypeError('params must be an array (for ?) or a plain object (for :name)');
    }
    return bindNamed(sql, scan, params as Readonly<Record<string, unknown>>);
  };
}

/** An object literal or `Object.create(null)`, from this realm or another (`vm`, an iframe). */
function isPlainObject(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function bindPositional(sql: string, scan: SqlScan, values: readonly unknown[]): BoundStatement {
  const placeholders = scan.positional;
  checkCount(Math.max(placeholders.length, values.length));
  const problems: string[] = [];
  if (placeholders.length !== values.length) {
    problems.push(
      `the SQL has ${plural(placeholders.length, '? placeholder')} but ${plural(values.length, 'value')} ${values.length === 1 ? 'was' : 'were'} given`,
    );
    if (values.length > placeholders.length) {
      const hidden = scan.skipped.filter((span) => sql.slice(span.start, span.end).includes('?'));
      const first = hidden[0];
      if (first !== undefined) {
        const at = sql.indexOf('?', first.start);
        problems.push(`a ? inside a ${first.kind} (${position(sql, at)}) isn't a placeholder`);
      }
    }
  }
  const named = scan.named[0];
  if (named !== undefined) {
    problems.push(
      `the SQL has a :${named.name} placeholder (${position(sql, named.start)}) but the values are an array: write ?, or pass the values as an object`,
    );
  }
  if (problems.length > 0) throw paramError(sql, scan, problems);
  if (placeholders.length === 0) return { sql, params: [] };
  const prefix = parameterPrefix(scan.variables, placeholders.length);
  const params: BoundParameter[] = [];
  const names: string[] = [];
  for (let k = 0; k < placeholders.length; k += 1) {
    const name = `@${prefix}${k + 1}`;
    names.push(name);
    params.push({ name, key: k, value: values[k] });
  }
  return { sql: replacePlaceholders(sql, placeholders, names), params };
}

function bindNamed(
  sql: string,
  scan: SqlScan,
  values: Readonly<Record<string, unknown>>,
): BoundStatement {
  const problems: string[] = [];
  const first = scan.positional[0];
  if (first !== undefined) {
    problems.push(
      `the SQL has a ? placeholder (${position(sql, first.start)}) but the parameters are named: write :name, or pass the values as an array`,
    );
  }
  // Distinct names by first appearance.
  const order: string[] = [];
  const firstUse = new Map<string, number>();
  for (const placeholder of scan.named) {
    const name = placeholder.name as string;
    if (!firstUse.has(name)) {
      firstUse.set(name, placeholder.start);
      order.push(name);
    }
  }
  const keys = Object.keys(values);
  checkCount(Math.max(order.length, keys.length));
  const missing = order.filter((name) => !Object.hasOwn(values, name));
  if (missing.length > 0) {
    const listed = missing
      .slice(0, 5)
      .map((name) => `:${name} (${position(sql, firstUse.get(name) as number)})`);
    if (missing.length > 5) listed.push(`and ${missing.length - 5} more`);
    problems.push(`no value for ${listed.join(', ')}`);
  }
  const unused = keys.filter((key) => !firstUse.has(key));
  for (const key of unused.slice(0, 5)) problems.push(unusedProblem(sql, scan, key));
  if (unused.length > 5) problems.push(`and ${unused.length - 5} more values aren't used`);
  if (problems.length > 0) throw paramError(sql, scan, problems);

  if (order.length === 0) return { sql, params: [] };
  const prefix = parameterPrefix(scan.variables, order.length);
  const nameOf = new Map<string, string>();
  const params: BoundParameter[] = [];
  for (const [k, key] of order.entries()) {
    const name = `@${prefix}${k + 1}`;
    nameOf.set(key, name);
    params.push({ name, key, value: values[key] });
  }
  const names = scan.named.map((placeholder) => nameOf.get(placeholder.name as string) as string);
  return { sql: replacePlaceholders(sql, scan.named, names), params };
}

/** Why the value for `key` isn't used, as precisely as we can tell. */
function unusedProblem(sql: string, scan: SqlScan, key: string): string {
  const unused = `the value ${JSON.stringify(key)} isn't used`;
  const problem = `${unused}: the SQL has no :${key}`;
  if (!WHOLE_NAME.test(key)) {
    return `${problem}, and it can't (a placeholder name is a letter or _, then letters, digits and _)`;
  }
  // A `:key` in the text that isn't a placeholder: inside a literal or
  // comment, or in code after a word character or a colon.
  const at = findName(sql, key);
  if (at === -1) return problem;
  const inside = scan.skipped.find((span) => span.start <= at && at < span.end);
  if (inside !== undefined) return `${problem} outside a ${inside.kind} (${position(sql, at)})`;
  const before = sql.charCodeAt(at - 1);
  const what =
    before === COLON ? 'another :' : `${describe(before)}, which ASE reads as part of a word`;
  return `${unused}: the :${key} at ${position(sql, at)} isn't a placeholder, as it follows ${what}`;
}

/** The first `:key` in `sql` that isn't the start of a longer name. */
function findName(sql: string, key: string): number {
  const needle = `:${key}`;
  for (let at = sql.indexOf(needle); at !== -1; at = sql.indexOf(needle, at + 1)) {
    NAME.lastIndex = at + 1;
    if (NAME.exec(sql)?.[0] === key) return at;
  }
  return -1;
}

/** `'x'` for printable ASCII, else `U+00A0`. */
function describe(code: number): string {
  if (code > 0x20 && code < 0x7f) return `'${String.fromCharCode(code)}'`;
  return `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
}

function checkCount(count: number): void {
  if (count > MAX_PARAMETERS) {
    throw new AseError(
      'EPARAM',
      `${count} parameters is too many: a request carries at most ${MAX_PARAMETERS}`,
    );
  }
}

function paramError(sql: string, scan: SqlScan, problems: string[]): AseError {
  const open = scan.skipped.find((span) => !span.closed);
  if (open !== undefined) {
    problems.push(`a ${open.kind} starting at ${position(sql, open.start)} is never closed`);
  }
  return new AseError('EPARAM', problems.join('; '));
}

/**
 * The prefix for `count` parameters: `p`, giving `@p1`...`@p<count>`, or
 * with underscores added (`p_`, `p__`...) until none of those names is a
 * variable the SQL already has. ASE compares names case-sensitively on a
 * binary sort order but not on a case-insensitive one, so this compares
 * lowercased.
 */
export function parameterPrefix(variables: ReadonlySet<string>, count: number): string {
  let prefix = 'p';
  while (collides(variables, prefix, count)) prefix += '_';
  return prefix;
}

function collides(variables: ReadonlySet<string>, prefix: string, count: number): boolean {
  const start = `@${prefix}`;
  for (const variable of variables) {
    if (!variable.startsWith(start)) continue;
    const digits = variable.slice(start.length);
    if (/^[1-9][0-9]*$/.test(digits) && Number(digits) <= count) return true;
  }
  return false;
}

/** `sql` with each placeholder replaced by its name, spaced off any word it touches. */
export function replacePlaceholders(
  sql: string,
  placeholders: readonly Placeholder[],
  names: readonly string[],
): string {
  const out: string[] = [];
  let from = 0;
  // The last code unit written: in `??` the second parameter follows the
  // first one's digits, not a `?`.
  let last = NEWLINE;
  for (const [k, placeholder] of placeholders.entries()) {
    if (placeholder.start > from) {
      out.push(sql.slice(from, placeholder.start));
      last = sql.charCodeAt(placeholder.start - 1);
    }
    const name = names[k] as string;
    if (isWordChar(last)) out.push(' ');
    out.push(name);
    last = name.charCodeAt(name.length - 1);
    if (placeholder.end < sql.length && isWordChar(sql.charCodeAt(placeholder.end))) {
      out.push(' ');
      last = 0x20;
    }
    from = placeholder.end;
  }
  out.push(sql.slice(from));
  return out.join('');
}

/** `line 2, column 7` for a UTF-16 offset, both from 1. */
export function position(text: string, offset: number): string {
  let line = 1;
  let lineStart = 0;
  for (let at = text.indexOf('\n'); at !== -1 && at < offset; at = text.indexOf('\n', at + 1)) {
    line += 1;
    lineStart = at + 1;
  }
  return `line ${line}, column ${offset - lineStart + 1}`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
