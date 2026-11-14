// The `sql` tagged template: a statement and its values written in one
// piece, each `${value}` becoming a `?` placeholder (D36). It also holds
// the SQL types a parameter can be given (`sql.Int`, `sql.VarChar(20)`,
// src/types/param-types.ts).

import { AseError } from '../errors.ts';
import { output, type SqlTypes, sqlTypes, type TypedParam } from '../types/param-types.ts';
import { MAX_PARAMETERS, position, scanSql } from './placeholders.ts';

/** SQL with `?` placeholders and their values, in order. */
export interface Statement {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/**
 * Whether `value` is a {@link Statement}: an object with a string `sql`
 * and an array `params`, as the `sql` tag makes.
 */
export function isStatement(value: unknown): value is Statement {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<Statement>;
  return typeof candidate.sql === 'string' && Array.isArray(candidate.params);
}

/**
 * The `sql` tag: builds a {@link Statement} from a template literal, each
 * interpolated value becoming a parameter, so values never become SQL
 * text; and holds the SQL types (`sql.Int`, `sql.VarChar(20)`,
 * `sql.Decimal(10, 2)`...) to give a parameter as `{ type, value }`.
 */
export interface SqlTag extends SqlTypes {
  (strings: TemplateStringsArray, ...values: unknown[]): Statement;
  /**
   * An output parameter of a procedure call: `sql.Output(sql.Int)`, or
   * `sql.Output(sql.Int, 5)` to pass 5 in too. Its value comes back in the
   * call's `outputParams`. A length, precision or scale given bounds what
   * comes back; without one, a char or binary output is as long as the
   * server returns, a numeric or decimal one numeric(38) at the value's
   * scale.
   */
  Output(type: TypedParam['type'], value?: unknown): TypedParam;
}

/**
 * Builds a {@link Statement} from a template literal, each interpolated
 * value becoming a parameter, so values never become SQL text:
 *
 * ```ts
 * sql`select * from users where id = ${id} and name like ${pattern}`
 * // { sql: 'select * from users where id = ? and name like ?', params: [id, pattern] }
 * await conn.query(sql`select * from t where id = ${id}`);
 * ```
 *
 * A value goes where an expression can: not inside a string literal, a
 * quoted or bracketed identifier or a comment (`'%${x}%'` is an `EPARAM`
 * error; write `'%' + ${x} + '%'`), and not as an identifier or keyword.
 * A `?` or `:name` written in the template itself is an `EPARAM` error too,
 * as it has no value. A value may give its type:
 * `${{ type: sql.Decimal(10, 2), value: price }}`.
 */
export const sql: SqlTag = Object.freeze(Object.assign(statement, sqlTypes, { Output: output }));

function statement(strings: TemplateStringsArray, ...values: unknown[]): Statement {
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
