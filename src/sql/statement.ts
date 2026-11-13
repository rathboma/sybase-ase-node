// The `sql` tagged template: a statement and its values written in one
// piece, each `${value}` becoming a `?` placeholder (D36).

import { AseError } from '../errors.ts';
import { MAX_PARAMETERS, position, scanSql } from './placeholders.ts';

/** SQL with `?` placeholders and their values, in order. */
export interface Statement {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/**
 * Builds a {@link Statement} from a template literal, each interpolated
 * value becoming a parameter, so values never become SQL text:
 *
 * ```ts
 * sql`select * from users where id = ${id} and name like ${pattern}`
 * // { sql: 'select * from users where id = ? and name like ?', params: [id, pattern] }
 * ```
 *
 * A value goes where an expression can: not inside a string literal, a
 * quoted or bracketed identifier or a comment (`'%${x}%'` is an `EPARAM`
 * error; write `'%' + ${x} + '%'`), and not as an identifier or keyword.
 * A `?` or `:name` written in the template itself is an `EPARAM` error too,
 * as it has no value.
 */
export function sql(strings: TemplateStringsArray, ...values: unknown[]): Statement {
  const parts: string[] = [];
  const holes: number[] = [];
  let offset = 0;
  for (const [k, part] of strings.entries()) {
    if (part === undefined) {
      throw new TypeError('the sql template has an invalid escape sequence');
    }
    if (k > 0) {
      holes.push(offset);
      parts.push('?');
      offset += 1;
    }
    parts.push(part);
    offset += part.length;
  }
  const text = parts.join('');
  if (values.length > MAX_PARAMETERS) {
    throw new AseError(
      'EPARAM',
      `${values.length} parameters is too many: a request carries at most ${MAX_PARAMETERS}`,
    );
  }
  const scan = scanSql(text);
  const placeholders = new Set(scan.positional.map((placeholder) => placeholder.start));
  for (const [k, hole] of holes.entries()) {
    if (placeholders.has(hole)) continue;
    const span = scan.skipped.find((s) => s.start <= hole && hole < s.end);
    const where = span === undefined ? 'outside code' : `inside a ${span.kind}`;
    throw new AseError(
      'EPARAM',
      `value ${k + 1} of the sql template is ${where} (${position(text, hole)}), where it can't be a parameter`,
    );
  }
  const holeSet = new Set(holes);
  const stray = scan.positional.find((placeholder) => !holeSet.has(placeholder.start));
  if (stray !== undefined) {
    throw new AseError(
      'EPARAM',
      `the sql template has a ? (${position(text, stray.start)}) with no value: interpolate values with \${...}`,
    );
  }
  const named = scan.named[0];
  if (named !== undefined) {
    throw new AseError(
      'EPARAM',
      `the sql template has a :${named.name} placeholder (${position(text, named.start)}): interpolate values with \${...}`,
    );
  }
  return Object.freeze({ sql: text, params: Object.freeze([...values]) });
}
