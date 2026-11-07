// The driver's single-byte codecs against ASE's own tables
// (test/fixtures/charsets/ase157-single-byte.json, recorded from the 15.7
// utf8 server with tools/tdsprobe/charset_tables.py): for each charset the
// driver converts, every byte decodes to the character ASE makes of it,
// except where one of the two tables has no character for the byte and
// where they differ as listed here (02 §5.4). And iconv-lite's namesakes of
// the charsets the driver leaves to the `codec` option are wrong for them.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  ICONV_LITE_ENCODINGS,
  ICONV_LITE_MISMATCHES,
  type IconvLite,
  iconvLiteCodecs,
} from '../../src/charset/iconv-lite.ts';
import { type Charset, resolveCharset } from '../../src/charset/index.ts';

const iconv = createRequire(import.meta.url)('iconv-lite') as IconvLite & {
  encodingExists(name: string): boolean;
};

interface Tables {
  readonly server: string;
  /** Per charset, per byte: the characters ASE made of it, as hex code points; null for 0x00 and 0x27. */
  readonly charsets: Record<string, (string | null)[]>;
}

const TABLES = JSON.parse(
  readFileSync(new URL('../fixtures/charsets/ase157-single-byte.json', import.meta.url), 'utf8'),
) as Tables;

/** What ASE makes of each byte, by charset. */
function aseTable(name: string): Map<number, string> {
  const table = new Map<number, string>();
  TABLES.charsets[name]?.forEach((entry, byte) => {
    if (entry !== null) {
      table.set(byte, String.fromCodePoint(...entry.split(' ').map((hex) => parseInt(hex, 16))));
    }
  });
  return table;
}

/**
 * Bytes where ASE and iconv-lite each have a character, but not the same
 * one: box drawing (ASE's heavy lines for the DOS code pages' double
 * ones), a few marks, and Ω (U+03A9 in ASE, the ohm sign in iconv-lite).
 */
const DIFFERENCES: Record<string, readonly number[]> = {
  cp852: [0xb9, 0xba, 0xbb, 0xbc, 0xc8, 0xc9, 0xca, 0xcb, 0xcc, 0xcd, 0xce, 0xf2, 0xf7],
  cp855: [0x95],
  cp857: [0xb9, 0xba, 0xbb, 0xbc, 0xc8, 0xc9, 0xca, 0xcb, 0xcc, 0xcd, 0xce, 0xe6, 0xee, 0xf7, 0xfa],
  cp869: [0x8b, 0x8e, 0xb9, 0xba, 0xbb, 0xbc, 0xc8, 0xc9, 0xca, 0xcb, 0xcc, 0xcd, 0xce, 0xef],
  mac: [0xbd],
  macturk: [0xbd],
};

const UNASSIGNED = '�';

/**
 * What a table gives for a byte it has no character for: iconv-lite
 * U+FFFD; ASE U+FFFD, or the code point of the byte's own value (C1
 * controls, and Latin-1 where Microsoft has since added letters: cp1255
 * 0xCA, cp1256's 8 Urdu and Persian letters).
 */
function aseHasNone(byte: number, char: string): boolean {
  return char === UNASSIGNED || char.codePointAt(0) === byte;
}

const single = Object.keys(TABLES.charsets).filter(
  (name) => ICONV_LITE_ENCODINGS.has(name) || name === 'iso_1',
);

describe('the single-byte charsets, against ASE’s own tables', () => {
  it('cover every single-byte charset the driver converts', () => {
    expect(TABLES.server).toMatch(/^Adaptive Server Enterprise\/15\.7/);
    expect(single).toHaveLength(35);
  });

  it.each(single)('%s', (name) => {
    const charset: Charset = resolveCharset(name, { iconvLite: () => iconvLiteCodecs(iconv) });
    const differences: number[] = [];
    for (const [byte, theirs] of aseTable(name)) {
      const ours = charset.decode(Buffer.from([byte]));
      if (ours === theirs) {
        // And back: text ASE sends goes back as the same byte.
        if (ours !== UNASSIGNED)
          expect(charset.encode(ours), `0x${byte.toString(16)}`).toEqual(Buffer.from([byte]));
      } else if (ours !== UNASSIGNED && !aseHasNone(byte, theirs)) {
        differences.push(byte);
      }
    }
    expect(differences).toEqual(DIFFERENCES[name] ?? []);
  });

  it.each([...ICONV_LITE_MISMATCHES.keys()].filter((name) => name in TABLES.charsets))(
    '%s: iconv-lite’s namesake would get it wrong',
    (name) => {
      // iconv-lite's namesake: its alias of the same name, Mac Greek, or
      // for mac_euro the Mac Roman it extends.
      const namesake = { macgrk2: 'macgreek', mac_euro: 'macintosh' }[name] ?? name;
      const table = aseTable(name);
      if (!iconv.encodingExists(namesake)) {
        expect(name).toMatch(/^(roman9|kz1048)$/);
        return;
      }
      const wrong = [...table].filter(([byte, theirs]) => {
        const ours = iconv.decode(Buffer.from([byte]), namesake);
        return ours !== theirs && ours !== UNASSIGNED && !aseHasNone(byte, theirs);
      });
      expect(wrong.length).toBeGreaterThan(0);
      if (name === 'mac_euro') expect(table.get(0xdb)).toBe('€');
    },
  );
});
