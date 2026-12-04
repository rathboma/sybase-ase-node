#!/usr/bin/env node
// Checks the package as npm would publish it: packs it (run `npm run build`
// first), checks the tarball's file list, then installs it into a scratch
// project and loads both entry points through `import` and `require`, with
// their type declarations present. Used by `npm run check:package` (CI) and
// the release workflow, so what reaches npm has been loaded at least once.
//
//   node tools/check-pack.mjs [--keep]   (--keep leaves the scratch dir)

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const keep = process.argv.includes('--keep');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (args, cwd) =>
  execFileSync(npm, args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' });

const fail = (msg) => {
  console.error(`check-pack: ${msg}`);
  process.exitCode = 1;
};

const scratch = mkdtempSync(join(tmpdir(), 'sybase-ase-node-pack-'));
try {
  const [packed] = JSON.parse(run(['pack', '--json', '--pack-destination', scratch], root));
  const files = new Set(packed.files.map((f) => f.path));

  const required = [
    'package.json',
    'README.md',
    'LICENSE',
    'NOTICE',
    'CHANGELOG.md',
    'debug/package.json',
    'dist/index.mjs',
    'dist/index.cjs',
    'dist/index.d.mts',
    'dist/index.d.cts',
    'dist/debug.mjs',
    'dist/debug.cjs',
    'dist/debug.d.mts',
    'dist/debug.d.cts',
  ];
  for (const f of required) if (!files.has(f)) fail(`missing from the tarball: ${f}`);
  const allowed = /^(dist\/|debug\/package\.json$|(package\.json|README\.md|LICENSE|NOTICE|CHANGELOG\.md)$)/;
  for (const f of files) if (!allowed.test(f)) fail(`unexpected file in the tarball: ${f}`);

  // A scratch project that installs the tarball like a user would.
  const app = join(scratch, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), '{"name":"pack-check","private":true}\n');
  run(['install', '--no-audit', '--no-fund', '--no-save', join(scratch, packed.filename)], app);

  const installed = join(app, 'node_modules', 'sybase-ase-node');
  const pkg = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  if (pkg.version !== packed.version) fail(`installed ${pkg.version}, packed ${packed.version}`);

  const probe = (label, code, type) => {
    const file = join(app, `probe.${type}`);
    writeFileSync(file, code);
    try {
      const out = execFileSync(process.execPath, [file], { cwd: app, encoding: 'utf8' }).trim();
      console.log(`check-pack: ${label}: ${out}`);
    } catch (err) {
      fail(`${label} failed:\n${err.stderr || err.message}`);
    }
  };
  const expect = `
    for (const [name, mod] of [['main', main], ['debug', debug]]) {
      const want = name === 'main' ? ['connect', 'createPool', 'sql'] : ['captureTraffic'];
      for (const k of want) if (typeof mod[k] !== 'function' && typeof mod[k] !== 'object')
        throw new Error(name + ' export missing: ' + k);
    }
    console.log(Object.keys(main).length + ' exports');`;
  probe(
    'import (ESM)',
    `import * as main from 'sybase-ase-node';\nimport * as debug from 'sybase-ase-node/debug';\n${expect}\n`,
    'mjs',
  );
  probe(
    'require (CJS)',
    `const main = require('sybase-ase-node');\nconst debug = require('sybase-ase-node/debug');\n${expect}\n`,
    'cjs',
  );
} finally {
  if (keep) console.log(`check-pack: scratch dir kept at ${scratch}`);
  else rmSync(scratch, { recursive: true, force: true });
}
if (!process.exitCode) console.log('check-pack: ok');
