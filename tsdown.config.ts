import { defineConfig, type UserConfig } from 'tsdown';

const config: UserConfig = defineConfig({
  // `sybase-ase-node` and `sybase-ase-node/debug`.
  entry: ['src/index.ts', 'src/debug.ts'],
  format: ['esm', 'cjs'],
  platform: 'node',
  target: 'node22.12',
  dts: true,
  // The output is unminified and keeps `//#region src/...` markers, so maps
  // would add little, and they would point at src/, which isn't published.
  sourcemap: false,
  clean: true,
  // Dual ESM + CJS on purpose: Jest (CJS) consumers such as Beekeeper's
  // integration tests can't load ESM-only packages (ecosystem.md §5.3).
  checks: { legacyCjs: false },
});

export default config;
