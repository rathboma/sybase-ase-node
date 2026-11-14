// The parameter type descriptors (src/types/param-types.ts): the sql.*
// types, what counts as a typed parameter, and how a typed parameter's
// type resolves. The encoding of each type is param-encoder.test.ts.

import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { builtInCharset } from '../../../src/charset/index.ts';
import type { AseTypeName } from '../../../src/types/column-metadata.ts';
import { encodeParam } from '../../../src/types/param-encoder.ts';
import {
  isTypedParam,
  output,
  resolveType,
  type SqlType,
  sqlTypes as sql,
} from '../../../src/types/param-types.ts';

describe('sql types', () => {
  it('name ASE types, with their arguments', () => {
    expect(sql.Int).toEqual({ type: 'int' });
    expect(sql.UnsignedBigInt).toEqual({ type: 'unsigned bigint' });
    expect(sql.VarChar(20)).toEqual({ type: 'varchar', length: 20 });
    expect(sql.VarChar()).toEqual({ type: 'varchar' });
    expect(sql.UniChar(3)).toEqual({ type: 'unichar', length: 3 });
    expect(sql.Decimal(10, 2)).toEqual({ type: 'decimal', precision: 10, scale: 2 });
    expect(sql.Numeric(5)).toEqual({ type: 'numeric', precision: 5 });
    expect(sql.Numeric()).toEqual({ type: 'numeric' });
  });

  it('are frozen', () => {
    expect(Object.isFrozen(sql)).toBe(true);
    expect(Object.isFrozen(sql.Int)).toBe(true);
    expect(Object.isFrozen(sql.VarChar(2))).toBe(true);
  });

  it('refuse bad arguments with a RangeError: they are in the code', () => {
    expect(() => sql.VarChar(0)).toThrow(RangeError);
    expect(() => sql.VarChar(1.5)).toThrow(RangeError);
    expect(() => sql.Binary(2 ** 31)).toThrow(RangeError);
    expect(() => sql.Decimal(0)).toThrow(RangeError);
    expect(() => sql.Decimal(39)).toThrow("a decimal's precision is 1 to 38, not 39");
    expect(() => sql.Decimal(5, 6)).toThrow("a decimal(5, s)'s scale is 0 to 5, not 6");
    expect(() => sql.Numeric(5, -1)).toThrow(RangeError);
  });
});

describe('output (sql.Output)', () => {
  it('is a frozen typed parameter flagged output, its value NULL unless given', () => {
    const out = output(sql.VarChar(20));
    expect(out).toEqual({ type: { type: 'varchar', length: 20 }, value: null, output: true });
    expect(Object.isFrozen(out)).toBe(true);
    expect(isTypedParam(out)).toBe(true);
    expect(output('int', 5)).toEqual({ type: 'int', value: 5, output: true });
    expect(output(sql.Decimal)).toMatchObject({ type: sql.Decimal });
  });

  it('refuses what isn’t a type at once, with EPARAM', () => {
    expect(() => output('nope' as never)).toThrow(expect.objectContaining({ code: 'EPARAM' }));
    expect(() => output(undefined as never)).toThrow(expect.objectContaining({ code: 'EPARAM' }));
  });
});

describe('isTypedParam', () => {
  it('is a plain object with a type of its own', () => {
    expect(isTypedParam({ type: 'int', value: 1 })).toBe(true);
    expect(isTypedParam({ type: sql.Int })).toBe(true);
    expect(isTypedParam(Object.assign(Object.create(null), { type: 'int' }))).toBe(true);
    // A plain object of another realm.
    expect(isTypedParam(runInNewContext('({ type: "int", value: 1 })'))).toBe(true);
  });

  it('is nothing else', () => {
    class Typed {
      type = 'int';
    }
    for (const value of [null, undefined, 'int', 1, [], { value: 1 }, new Typed(), new Date()]) {
      expect(isTypedParam(value)).toBe(false);
    }
    expect(isTypedParam(Object.create({ type: 'int' }))).toBe(false);
  });
});

describe('resolveType', () => {
  it('applies the parameter’s overrides to the type', () => {
    expect(resolveType({ type: sql.VarChar(20), value: 'a', length: 30 })).toEqual({
      type: 'varchar',
      length: 30,
    });
    expect(resolveType({ type: 'decimal', precision: 10, scale: 2, value: 1 })).toEqual({
      type: 'decimal',
      precision: 10,
      scale: 2,
    });
    expect(resolveType({ type: sql.Decimal(10, 2), scale: 4, value: 1 })).toEqual({
      type: 'decimal',
      precision: 10,
      scale: 4,
    });
  });

  it('takes an uncalled factory as called without arguments', () => {
    expect(resolveType({ type: sql.VarChar, value: 'a' })).toEqual({ type: 'varchar' });
    expect(resolveType({ type: sql.Decimal, value: 1 })).toEqual({ type: 'decimal' });
  });

  it('takes a type object of any origin', () => {
    const type: SqlType = JSON.parse('{"type":"varbinary","length":8}');
    expect(resolveType({ type, value: null })).toEqual({ type: 'varbinary', length: 8 });
  });

  it('refuses what isn’t a type with EPARAM, and a scale past an override', () => {
    for (const type of [42, null, {}, () => sql.Int, 'integer', 'nvarchar']) {
      expect(() => resolveType({ type: type as never, value: 1 })).toThrow(
        expect.objectContaining({ code: 'EPARAM' }),
      );
    }
    expect(() => resolveType({ type: sql.Decimal(10, 8), precision: 5, value: 1 })).toThrow(
      expect.objectContaining({ code: 'EPARAM' }),
    );
  });
});

describe('column types as parameter types', () => {
  // Every name a column's metadata can give (src/types/column-metadata.ts).
  const SENDABLE: AseTypeName[] = [
    'tinyint',
    'smallint',
    'int',
    'bigint',
    'unsigned smallint',
    'unsigned int',
    'unsigned bigint',
    'real',
    'float',
    'bit',
    'money',
    'smallmoney',
    'datetime',
    'smalldatetime',
    'date',
    'time',
    'bigdatetime',
    'bigtime',
    'numeric',
    'decimal',
    'char',
    'varchar',
    'unichar',
    'univarchar',
    'text',
    'unitext',
    'binary',
    'varbinary',
    'image',
  ];
  const NOT_SENDABLE: AseTypeName[] = [
    'xml',
    'text_locator',
    'image_locator',
    'unitext_locator',
    'java',
    'sensitivity',
    'boundary',
    'interval',
    'void',
  ];
  const utf8 = builtInCharset('utf8');
  if (utf8 === undefined) throw new Error('utf8');
  const ctx = { byteOrder: 'le', charset: utf8, serverCharset: utf8, timeZone: 'utc' } as const;

  it.each(SENDABLE)('%s: a NULL of it can be sent', (type) => {
    expect(encodeParam('@p1', { type, value: null }, ctx).data.length).toBeGreaterThan(0);
  });

  it.each(NOT_SENDABLE)('%s: EPARAM', (type) => {
    expect(() => encodeParam('@p1', { type, value: null }, ctx)).toThrow(
      `${type} isn't a type the driver can send a parameter as`,
    );
  });
});
