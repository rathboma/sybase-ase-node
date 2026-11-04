import { describe, expect, it } from 'vitest';
import * as entry from '../../src/index.ts';

describe('package entry point', () => {
  it('exports a semver version string', () => {
    expect(entry.version).toMatch(/^\d+\.\d+\.\d+(?:-[\w.]+)?$/);
  });

  it('exports connect(), the error classes and the query channel name', () => {
    expect(Object.keys(entry).sort()).toEqual([
      'AseError',
      'QUERY_CHANNEL',
      'ServerError',
      'connect',
      'isAseError',
      'version',
    ]);
    expect(entry.QUERY_CHANNEL).toBe('sybase-ase-node:query');
    expect(entry.connect).toBeTypeOf('function');
  });
});
