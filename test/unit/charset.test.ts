import { describe, expect, it } from 'vitest';
import { charsetFor, DEFAULT_CHARSET } from '../../src/charset/index.ts';
import { quoteIdentifier } from '../../src/sql/identifier.ts';

describe('charsetFor', () => {
  it('knows utf8, the default, and iso_1, whatever the case', () => {
    expect(DEFAULT_CHARSET.name).toBe('utf8');
    expect(charsetFor('UTF8')).toBe(DEFAULT_CHARSET);
    expect(charsetFor('iso_1')?.name).toBe('iso_1');
    expect(charsetFor('cp850')).toBeUndefined();
  });

  it('converts both ways', () => {
    const utf8 = DEFAULT_CHARSET;
    expect(utf8.encode('é€')).toEqual(Buffer.from([0xc3, 0xa9, 0xe2, 0x82, 0xac]));
    expect(utf8.decode(Buffer.from([0xc3, 0xa9]))).toBe('é');
    const iso1 = charsetFor('iso_1');
    expect(iso1?.encode('café')).toEqual(Buffer.from('café', 'latin1'));
    expect(iso1?.decode(Buffer.from([0x63, 0xe9]))).toBe('cé');
  });

  it('refuses text iso_1 can’t hold with ECHARSET', () => {
    expect(() => charsetFor('iso_1')?.encode('5 €')).toThrow(
      expect.objectContaining({ code: 'ECHARSET', message: expect.stringContaining('U+20AC') }),
    );
  });
});

describe('quoteIdentifier', () => {
  it('brackets a name and doubles any closing bracket', () => {
    expect(quoteIdentifier('ase_node_test')).toBe('[ase_node_test]');
    expect(quoteIdentifier('my db')).toBe('[my db]');
    expect(quoteIdentifier('a]b]]')).toBe('[a]]b]]]]]');
  });
});
