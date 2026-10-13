// ARCHITECTURE "Rule 1": the protocol core is sans-I/O. No sockets, timers
// or promises under these directories, so it can be replayed and fuzzed
// synchronously.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SANS_IO_DIRS = ['src/protocol', 'src/types', 'src/charset', 'src/sql'];

const IO_MODULES =
  /\bfrom\s+['"](?:node:)?(?:net|tls|dgram|dns|fs|fs\/promises|http|https|http2|child_process|timers|timers\/promises|worker_threads)['"]/;
const ASYNC_OR_TIMERS =
  /\b(?:Promise|async|await|setTimeout|setInterval|setImmediate|queueMicrotask|nextTick)\b/;

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts'))
    .map((name) => join(dir, name));
}

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

const files = SANS_IO_DIRS.flatMap((dir) => sourceFiles(join(ROOT, dir)));

describe('sans-I/O core', () => {
  it('has files to check', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files.map((file) => [relative(ROOT, file), file]))('%s', (_, file) => {
    const lines = withoutComments(readFileSync(file, 'utf8')).split('\n');
    const offending = lines.filter((line) => IO_MODULES.test(line) || ASYNC_OR_TIMERS.test(line));
    expect(offending).toEqual([]);
  });
});
