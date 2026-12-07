import { describe, expect, it } from 'vitest';
import * as entry from '../../src/index.ts';

describe('package entry point', () => {
  it('exports a semver version string', () => {
    expect(entry.version).toMatch(/^\d+\.\d+\.\d+(?:-[\w.]+)?$/);
  });

  it('exports connect(), createPool(), the error classes, the query channel name, IsolationLevel, iconvLiteCodecs, parseConnectionUrl and sql', () => {
    expect(Object.keys(entry).sort()).toEqual([
      'AseError',
      'IsolationLevel',
      'QUERY_CHANNEL',
      'ServerError',
      'connect',
      'createPool',
      'iconvLiteCodecs',
      'isAseError',
      'parseConnectionUrl',
      'sql',
      'version',
    ]);
    expect(entry.QUERY_CHANNEL).toBe('sybase-ase-node:query');
    expect(entry.connect).toBeTypeOf('function');
    expect(entry.createPool).toBeTypeOf('function');
    expect(entry.IsolationLevel).toEqual({
      READ_UNCOMMITTED: 0,
      READ_COMMITTED: 1,
      REPEATABLE_READ: 2,
      SERIALIZABLE: 3,
    });
  });

  it('sql is the template tag and holds the SQL types and Output', () => {
    const id = 7;
    expect(entry.sql`select * from t where id = ${id}`).toEqual({
      sql: 'select * from t where id = ?',
      params: [7],
    });
    expect(entry.sql.Int).toEqual({ type: 'int' });
    expect(entry.sql.Decimal(10, 2)).toEqual({ type: 'decimal', precision: 10, scale: 2 });
    expect(entry.sql.Output(entry.sql.Int)).toEqual({
      type: { type: 'int' },
      value: null,
      output: true,
    });
    expect(Object.isFrozen(entry.sql)).toBe(true);
  });
});
