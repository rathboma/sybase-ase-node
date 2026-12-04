// The scripts in examples/ against the live server (issue #45): each one
// runs as a user would run it, `node examples/<x>.mjs`, importing the
// package by its name (Node resolves a package's own name to its
// `exports`), so the build runs first and the examples test dist/.

import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const examples = readdirSync(join(root, 'examples')).filter((name) => name.endsWith('.mjs'));
let scratch = '';

const env = {
  ...process.env,
  ASE_HOST: serverConfig.host,
  ASE_PORT: String(serverConfig.port),
  ASE_USER: serverConfig.user,
  ASE_PASSWORD: serverConfig.password,
  ASE_DATABASE: serverConfig.database,
};

async function example(name: string, ...args: string[]): Promise<string> {
  const { stdout } = await run(process.execPath, [join('examples', name), ...args], {
    cwd: root,
    env,
    timeout: 25_000, // under the project's 30 s testTimeout, so the child's error shows
  });
  return stdout;
}

describeIntegration('examples/', () => {
  beforeAll(async () => {
    // Shell out through npm so Windows finds npm.cmd.
    await run('npm', ['run', 'build'], { cwd: root, shell: process.platform === 'win32' });
    scratch = mkdtempSync(join(tmpdir(), 'ase-examples-'));
  }, 120_000);

  afterAll(() => {
    if (scratch !== '') rmSync(scratch, { recursive: true, force: true });
  });

  it('has the examples the README lists', () => {
    expect(examples.sort()).toEqual([
      'basic-query.mjs',
      'catalog.mjs',
      'pool.mjs',
      'stored-procedure.mjs',
      'stream-to-csv.mjs',
      'transaction.mjs',
    ]);
  });

  it('basic-query.mjs', async () => {
    const out = await example('basic-query.mjs');
    expect(out).toContain("Ada O'Brien");
    expect(out).toContain('81000.50');
    expect(out).toContain('counting people');
    expect(out).toContain('executeMany row counts: [ 1, 1 ]');
  });

  it('stream-to-csv.mjs', async () => {
    const file = join(scratch, 'export.csv');
    const out = await example('stream-to-csv.mjs', file);
    const lines = readFileSync(file, 'utf8').trimEnd().split('\r\n');
    expect(lines[0]).toBe('id,name,type,crdate,number');
    expect(out).toContain(`wrote ${lines.length - 1} rows`);
    expect(lines.length).toBeGreaterThan(20);
  });

  it('stored-procedure.mjs', async () => {
    const out = await example('stored-procedure.mjs');
    expect(out).toContain("total: '179.91'");
    expect(out).toContain("'2': '199.90'");
    expect(out).toMatch(/error 20001 in example_order_total_\d+ line \d+/);
  });

  it('transaction.mjs', async () => {
    const out = await example('transaction.mjs');
    expect(out).toContain("after commit: { alice: '70.0000', bob: '80.0000' }");
    expect(out).toContain("outer kept, inner undone: { alice: '71.0000', bob: '80.0000' }");
    expect(out).toContain("by hand: { alice: '71.0000', bob: '85.0000' } in a transaction: false");
  });

  it('pool.mjs', async () => {
    const out = await example('pool.mjs');
    expect(out).toContain('sum on one connection: 10');
    expect(out).toContain('transaction returned');
  });

  it('catalog.mjs', async () => {
    const out = await example('catalog.mjs');
    expect(out).toMatch(/example_catalog_orders_\d+_customer: customer, placed DESC/);
    expect(out).toMatch(/example_catalog_place_\d+\(@customer varchar, @total money\)/);
    expect(out).toMatch(/source of example_catalog_place_\d+:\ncreate procedure/);
    expect(out).toMatch(/sp_help example_catalog_orders_\d+: \d+ result sets/);
  });
});
