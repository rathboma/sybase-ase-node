import { describe, expect, it } from 'vitest';
import * as entry from '../../src/index.ts';

describe('package entry point', () => {
  it('exports a semver version string', () => {
    expect(entry.version).toMatch(/^\d+\.\d+\.\d+(?:-[\w.]+)?$/);
  });

  it('exports the error classes', () => {
    expect(Object.keys(entry).sort()).toEqual(['AseError', 'ServerError', 'isAseError', 'version']);
  });
});
