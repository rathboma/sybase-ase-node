// A prepared statement's placeholders (D47): `?`s kept as ASE reads them,
// `:name`s rewritten to `?`s, and an execution's values put in their order.

import { describe, expect, it } from 'vitest';
import { bindPrepared, preparedText } from '../../../src/sql/prepared.ts';
import { sql } from '../../../src/sql/statement.ts';

describe('preparedText', () => {
  it('keeps ? placeholders as they are', () => {
    expect(preparedText('insert t values (?, ?)')).toEqual({
      sql: 'insert t values (?, ?)',
      names: undefined,
      count: 2,
    });
  });

  it('rewrites :name placeholders to ?, one per use, names in order', () => {
    expect(preparedText('update t set a = :a where id = :id or parent = :id')).toEqual({
      sql: 'update t set a = ? where id = ? or parent = ?',
      names: ['a', 'id', 'id'],
      count: 3,
    });
  });

  it('leaves placeholders inside literals, quoted identifiers and comments alone', () => {
    const text = 'select 1 from t where a = :a and b = \':b\' /* :c ? */ and "?" = ? -- :d';
    expect(() => preparedText(text)).toThrow(expect.objectContaining({ code: 'EPARAM' }));
    expect(preparedText("select 1 from t where a = :a and b = ':b' /* :c ? */")).toEqual({
      sql: "select 1 from t where a = ? and b = ':b' /* :c ? */",
      names: ['a'],
      count: 1,
    });
    expect(preparedText("select '?' where a = ? -- ?").count).toBe(1);
  });

  it('refuses SQL with both kinds', () => {
    expect(() => preparedText('select 1 where a = ? and b = :b')).toThrow(
      /both a \? placeholder \(line 1, column 20\) and a :b placeholder/,
    );
  });

  it('has no placeholders: count 0', () => {
    expect(preparedText('select 1')).toEqual({ sql: 'select 1', names: undefined, count: 0 });
  });
});

describe('bindPrepared', () => {
  const positional = preparedText('insert t values (?, ?)');
  const named = preparedText('update t set a = :a where id = :id or parent = :id');

  it('an array for ? placeholders, in order', () => {
    expect(bindPrepared(positional, [1, 'x'])).toEqual([
      { label: '?1', value: 1 },
      { label: '?2', value: 'x' },
    ]);
  });

  it('an object for :name placeholders, a value per use, each read once', () => {
    let reads = 0;
    const values = {
      a: 'x',
      get id() {
        reads += 1;
        return 5;
      },
    };
    expect(bindPrepared(named, values)).toEqual([
      { label: ':a', value: 'x' },
      { label: ':id', value: 5 },
      { label: ':id', value: 5 },
    ]);
    expect(reads).toBe(1);
  });

  it("refuses values that don't match the placeholders", () => {
    const fails = (text: ReturnType<typeof preparedText>, params: unknown, pattern: RegExp) =>
      expect(() => bindPrepared(text, params as never)).toThrow(pattern);
    fails(positional, [1], /has 2 \? placeholders but 1 value was given/);
    fails(positional, [1, 2, 3], /but 3 values were given/);
    fails(positional, { a: 1 }, /pass the values as an array/);
    fails(positional, undefined, /has 2 placeholders but no values were given/);
    fails(named, [1, 2], /named \(:a\): pass the values as an object/);
    fails(named, { a: 1 }, /no value for :id/);
    fails(named, { a: 1, id: 2, b: 3 }, /the statement has no :b/);
    fails(preparedText('select 1'), { a: 1 }, /no placeholders, but values were given/);
    expect(() => bindPrepared(positional, 'x' as never)).toThrow(TypeError);
  });

  it('no placeholders: no values, an empty array or an empty object', () => {
    const none = preparedText('select 1');
    expect(bindPrepared(none, undefined)).toEqual([]);
    expect(bindPrepared(none, [])).toEqual([]);
    expect(bindPrepared(none, {})).toEqual([]);
  });

  it('refuses output parameters', () => {
    expect(() => bindPrepared(positional, [1, sql.Output(sql.Int)])).toThrow(
      expect.objectContaining({
        code: 'EPARAM',
        message: expect.stringMatching(/^parameter \?2: output/),
      }),
    );
  });
});
