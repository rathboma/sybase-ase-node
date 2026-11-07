// The built-in single-byte charsets against ASE's own tables
// (test/fixtures/charsets/ase157-single-byte.json, recorded from the 15.7
// utf8 server with tools/tdsprobe/charset_tables.py; src/charset/ase-tables.ts
// is generated from it by tools/gen-charset-tables.mjs): every byte decodes
// to the character ASE makes of it, and every character goes back as that
// byte, so text reads and writes as the server converts it (02 §5.4).

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import type { IconvLite } from '../../src/charset/iconv-lite.ts';
import { builtInCharset } from '../../src/charset/index.ts';
import { TABLE_CHARSETS } from '../../src/charset/single-byte.ts';

interface Tables {
  readonly server: string;
  /** Per charset, per byte: the characters ASE made of it, as hex code points; null for 0x00 and 0x27. */
  readonly charsets: Record<string, (string | null)[]>;
}

const TABLES = JSON.parse(
  readFileSync(new URL('../fixtures/charsets/ase157-single-byte.json', import.meta.url), 'utf8'),
) as Tables;

const iconv = createRequire(import.meta.url)('iconv-lite') as IconvLite;

/** What ASE makes of each byte, by charset; NUL and the quote, which can't be sent in a literal, as themselves. */
function aseTable(name: string): string[] {
  return (TABLES.charsets[name] ?? []).map((entry, byte) =>
    entry === null
      ? String.fromCharCode(byte)
      : String.fromCodePoint(...entry.split(' ').map((hex) => Number.parseInt(hex, 16))),
  );
}

const names = Object.keys(TABLES.charsets);

describe('the single-byte charsets, against ASE’s own tables', () => {
  it('are built in, every one ASE has but ascii_8, ascii_7 and utf8', () => {
    expect(TABLES.server).toMatch(/^Adaptive Server Enterprise\/15\.7/);
    expect(names).toHaveLength(41);
    expect([...TABLE_CHARSETS].sort()).toEqual(names.filter((n) => n !== 'iso_1').sort());
  });

  it.each(names)('%s', (name) => {
    const charset = builtInCharset(name);
    const table = aseTable(name);
    expect(table).toHaveLength(256);
    table.forEach((char, byte) => {
      const at = `0x${byte.toString(16)}`;
      expect(charset?.decode(Buffer.from([byte])), at).toBe(char);
      if (char !== '�') expect(charset?.encode(char), at).toEqual(Buffer.from([byte]));
    });
    // A whole table at once, as a value arrives.
    const all = Buffer.from(table.map((_, byte) => byte));
    expect(charset?.decode(all)).toBe(table.join(''));
  });

  // Why iconv-lite isn't used for them: its tables are other charsets, or
  // other versions, in places that matter (02 §5.4).
  it.each([
    ['greek8', 'greek8', 0xd1], // HP Greek-8 Π; iconv-lite's alias is ISO 8859-7, Ρ
    ['turkish8', 'turkish8', 0xa1], // HP Turkish-8 Ç; ISO 8859-9 ¡
    ['macgrk2', 'macgreek', 0x81], // Α; ¹
    ['mac_euro', 'macintosh', 0xdb], // €; ¤
    ['cp1256', 'cp1256', 0x98], // no character (U+0098); ک
    ['cp852', 'cp852', 0xb9], // ┫; ╣
    ['iso88597', 'iso88597', 0xa4], // no character; €
  ])('%s differs from iconv-lite’s %s at byte %i', (name, namesake, byte) => {
    const bytes = Buffer.from([byte]);
    expect(builtInCharset(name)?.decode(bytes)).toBe(aseTable(name)[byte]);
    expect(iconv.decode(bytes, namesake)).not.toBe(aseTable(name)[byte]);
  });
});
