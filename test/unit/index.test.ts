import { describe, expect, it } from 'vitest';
import * as entry from '../../src/index.ts';

describe('package entry point', () => {
  it('exports a semver version string', () => {
    expect(entry.version).toMatch(/^\d+\.\d+\.\d+(?:-[\w.]+)?$/);
  });

  it('exports connect() and the error classes', () => {
    expect(Object.keys(entry).sort()).toEqual([
      'AseError',
      'ServerError',
      'connect',
      'isAseError',
      'version',
    ]);
    expect(entry.connect).toBeTypeOf('function');
  });
});
