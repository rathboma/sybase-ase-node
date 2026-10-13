import { describe, expect, it } from 'vitest';
import { version } from '../../src/index.ts';

describe('package entry point', () => {
  it('exports a semver version string', () => {
    expect(version).toMatch(/^\d+\.\d+\.\d+(?:-[\w.]+)?$/);
  });
});
