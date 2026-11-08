import { describe, expect, it } from 'vitest';
import { AseError } from '../../../src/errors.ts';
import { bindParameters, MAX_PARAMETERS } from '../../../src/sql/placeholders.ts';
import { sql } from '../../../src/sql/statement.ts';

function paramError(run: () => unknown): AseError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(AseError);
    expect((error as AseError).code).toBe('EPARAM');
    return error as AseError;
  }
  throw new Error('expected an EPARAM error');
}

/** A template strings array, as a tag receives it. */
function template(parts: (string | undefined)[]): TemplateStringsArray {
  return Object.assign([...parts], { raw: parts.map((p) => p ?? '') }) as never;
}

describe('sql template tag', () => {
  it('turns each value into a ? placeholder, in order', () => {
    const id = 42;
    const name = "o'brien";
    const statement = sql`select * from t where id = ${id} and name = ${name}`;
    expect(statement).toEqual({
      sql: 'select * from t where id = ? and name = ?',
      params: [42, "o'brien"],
    });
    expect(Object.isFrozen(statement)).toBe(true);
    expect(Object.isFrozen(statement.params)).toBe(true);
  });

  it('keeps the values as they are', () => {
    const value = { any: 'thing' };
    const statement = sql`select ${value}, ${undefined}, ${null}`;
    expect(statement.params[0]).toBe(value);
    expect(statement.params.slice(1)).toEqual([undefined, null]);
  });

  it('binds to @p1... like the same SQL with an array', () => {
    const statement = sql`select ${1} as a, '?' as q /* ? */, ${'b'} as b`;
    expect(bindParameters(statement.sql, statement.params)).toEqual({
      sql: `select @p1 as a, '?' as q /* ? */, @p2 as b`,
      params: [
        { name: '@p1', key: 0, value: 1 },
        { name: '@p2', key: 1, value: 'b' },
      ],
    });
  });

  it('takes a template with no values', () => {
    expect(sql`select 1`).toEqual({ sql: 'select 1', params: [] });
    expect(sql``).toEqual({ sql: '', params: [] });
  });

  it('rejects a value inside a literal, identifier or comment', () => {
    const x = 1;
    expect(paramError(() => sql`select '%${x}%'`).message).toBe(
      `value 1 of the sql template is inside a string literal (line 1, column 10), where it can't be a parameter`,
    );
    expect(paramError(() => sql`select ${x}, [${x}]`).message).toMatch(
      /^value 2 of the sql template is inside a bracketed identifier \(line 1, column 12\)/,
    );
    expect(paramError(() => sql`select 1\n-- ${x}`).message).toMatch(
      /^value 1 of the sql template is inside a line comment \(line 2, column 4\)/,
    );
    expect(paramError(() => sql`select 1 /* ${x}`).message).toMatch(/inside a block comment/);
    expect(paramError(() => sql`select "${x}"`).message).toMatch(
      /inside a quoted identifier or string/,
    );
  });

  it('rejects a ? of its own, which has no value', () => {
    expect(paramError(() => sql`select ?, ${1}`).message).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the message names the syntax
      'the sql template has a ? (line 1, column 8) with no value: interpolate values with ${...}',
    );
  });

  it('rejects a :name of its own', () => {
    expect(paramError(() => sql`select :a, ${1}`).message).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the message names the syntax
      'the sql template has a :a placeholder (line 1, column 8): interpolate values with ${...}',
    );
    expect(sql`lbl: select ${1}`.sql).toBe('lbl: select ?');
  });

  it('rejects an invalid escape sequence', () => {
    expect(() => sql(template(['select ', undefined]), 1)).toThrow(TypeError);
  });

  it(`takes ${MAX_PARAMETERS} values, and no more`, () => {
    const values = Array.from({ length: MAX_PARAMETERS }, (_, k) => k);
    const parts = (n: number) => ['select ', ...Array.from({ length: n }, () => ',')];
    expect(sql(template(parts(MAX_PARAMETERS)), ...values).params).toHaveLength(MAX_PARAMETERS);
    expect(paramError(() => sql(template(parts(MAX_PARAMETERS + 1)), ...values, 0)).message).toBe(
      `65536 parameters is too many: a request carries at most ${MAX_PARAMETERS}`,
    );
  });
});
