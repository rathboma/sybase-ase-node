import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  ICONV_LITE_ENCODINGS,
  ICONV_LITE_MISMATCHES,
  type IconvLite,
  iconvLiteCodecs,
} from '../../src/charset/iconv-lite.ts';
import {
  builtInCharset,
  type CharsetCodec,
  type CodecHook,
  codecCharset,
  DEFAULT_CHARSET,
  resolveCharset,
} from '../../src/charset/index.ts';
import { TABLE_CHARSETS } from '../../src/charset/single-byte.ts';
import { charsetResolver } from '../../src/session/charsets.ts';
import { loadIconvLite } from '../../src/session/iconv-lite.ts';
import { quoteIdentifier } from '../../src/sql/identifier.ts';

const iconv = createRequire(import.meta.url)('iconv-lite') as IconvLite & {
  encodingExists(name: string): boolean;
};
const iconvLite = (): CodecHook => iconvLiteCodecs(iconv);

/** A codec that knows only `map`'s characters, as a user's might. */
function tableCodec(map: Record<string, number>): CharsetCodec {
  const back = new Map(Object.entries(map).map(([char, byte]) => [byte, char]));
  return {
    encode(text) {
      return Uint8Array.from([...text], (char) => {
        const byte = map[char];
        if (byte === undefined) throw new Error(`no ${char}`);
        return byte;
      });
    },
    decode: (bytes) => Array.from(bytes, (byte) => back.get(byte) ?? '�').join(''),
  };
}

function thrown(run: () => unknown): { code?: string; message: string; cause?: unknown } {
  try {
    run();
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error('it did not throw');
}

describe('the built-in charsets', () => {
  it('are utf8, the default, iso_1, ascii_8, ascii_7 and ASE’s single-byte tables, whatever the case', () => {
    expect(DEFAULT_CHARSET.name).toBe('utf8');
    expect(builtInCharset('UTF8')).toBe(DEFAULT_CHARSET);
    for (const name of ['iso_1', 'ascii_8', 'ascii_7', 'cp850', 'greek8', 'roman9', 'kz1048']) {
      expect(builtInCharset(name.toUpperCase())?.name).toBe(name);
    }
    expect(builtInCharset('cp850')).toBe(builtInCharset('cp850'));
    expect(TABLE_CHARSETS.size).toBe(40);
    for (const name of ['sjis', 'eucksc', 'cp932', 'euccns', 'bogus']) {
      expect(builtInCharset(name)).toBeUndefined();
    }
  });

  it('convert both ways', () => {
    const utf8 = DEFAULT_CHARSET;
    expect(utf8.encode('é€😀')).toEqual(Buffer.from('é€😀', 'utf8'));
    expect(utf8.decode(Buffer.from([0xc3, 0xa9]))).toBe('é');
    for (const name of ['iso_1', 'ascii_8']) {
      const charset = builtInCharset(name);
      expect(charset?.encode('café\xff')).toEqual(Buffer.from('café\xff', 'latin1'));
      // ISO 8859-1: 0x80 is U+0080, where windows-1252 has €.
      expect(charset?.decode(Buffer.from([0x63, 0xe9, 0x80]))).toBe('cé\x80');
    }
    expect(builtInCharset('ascii_7')?.encode('cafe')).toEqual(Buffer.from('cafe'));
    const cp850 = builtInCharset('cp850');
    expect(cp850?.encode('cé')).toEqual(Buffer.from([0x63, 0x82]));
    expect(cp850?.decode(Buffer.from([0x63, 0x82]))).toBe('cé');
    // HP Greek-8, not the ISO 8859-7 iconv-lite calls greek8 (where 0xD1 is Ρ).
    expect(builtInCharset('greek8')?.decode(Buffer.from([0xd1, 0xd2]))).toBe('ΠΡ');
  });

  it('read and write the single-byte charsets as ASE does, not as the vendor tables', () => {
    // ASE's cp864 has ٪ at 0x25, where ASCII has %.
    const cp864 = builtInCharset('cp864');
    expect(cp864?.decode(Buffer.from([0x25]))).toBe('٪');
    expect(cp864?.encode('٪')).toEqual(Buffer.from([0x25]));
    expect(thrown(() => cp864?.encode('5%')).message).toBe(
      "U+0025 can't be sent in the session charset cp864",
    );
    // ASE's cp1256 is the table from before Microsoft added ک at 0x98.
    const cp1256 = builtInCharset('cp1256');
    expect(cp1256?.decode(Buffer.from([0x98]))).toBe('\x98');
    expect(thrown(() => cp1256?.encode('کتاب')).code).toBe('ECHARSET');
    // A byte ASE has no character for reads as U+FFFD, which can't be sent.
    const cp874 = builtInCharset('cp874');
    expect(cp874?.decode(Buffer.from([0xdb]))).toBe('�');
    expect(thrown(() => cp874?.encode('�')).code).toBe('ECHARSET');
  });

  it('decode long text whole', () => {
    const text = 'Grüße, '.repeat(2000);
    const cp850 = builtInCharset('cp850');
    expect(cp850?.decode(cp850.encode(text))).toBe(text);
  });

  it.each([
    ['iso_1', '5 €', 'U+20AC'],
    ['ascii_8', '中', 'U+4E2D'],
    ['ascii_7', 'café', 'U+00E9'],
    ['iso_1', 'a😀', 'U+1F600'],
    ['cp850', 'a😀', 'U+1F600'],
    ['utf8', 'a\ud83d', 'U+D83D'],
    ['utf8', 'a\ude00b', 'U+DE00'],
  ])('%s refuses %s with ECHARSET', (name, text, code) => {
    const error = thrown(() => builtInCharset(name)?.encode(text));
    expect(error.code).toBe('ECHARSET');
    expect(error.message).toBe(`${code} can't be sent in the session charset ${name}`);
  });
});

describe('resolveCharset', () => {
  it('asks the hook first, even for a built-in charset', () => {
    const cp1252 = tableCodec({ '€': 0x80, a: 0x61 });
    const asked: string[] = [];
    const hook = (name: string): CharsetCodec | undefined => {
      asked.push(name);
      return name === 'iso_1' ? cp1252 : undefined;
    };
    const charset = resolveCharset('ISO_1', { hook });
    expect(charset.name).toBe('iso_1');
    expect(charset.decode(Buffer.from([0x80, 0x61]))).toBe('€a');
    expect(charset.encode('a€')).toEqual(Buffer.from([0x61, 0x80]));
    // `undefined` or `null` leaves it to the driver.
    expect(resolveCharset('utf8', { hook })).toBe(DEFAULT_CHARSET);
    expect(resolveCharset('utf8', { hook: () => null })).toBe(DEFAULT_CHARSET);
    expect(asked).toEqual(['iso_1', 'utf8']);
  });

  it('a hook that throws, or returns no codec: ECHARSET', () => {
    const throws = thrown(() =>
      resolveCharset('cp850', {
        hook: () => {
          throw new Error('boom');
        },
      }),
    );
    expect(throws.code).toBe('ECHARSET');
    expect(throws.message).toBe('the charset cp850 failed in the codec option: boom');
    expect(throws.cause).toBeInstanceOf(Error);
    for (const odd of [{}, { encode: () => Buffer.alloc(0) }, 'cp850', 42]) {
      const error = thrown(() => resolveCharset('cp850', { hook: () => odd as never }));
      expect(error.code).toBe('ECHARSET');
      expect(error.message).toBe(
        'the codec option returned no { encode, decode } functions for cp850',
      );
    }
  });

  it('takes iconv-lite’s codec for the multi-byte charsets', () => {
    const sjis = resolveCharset('sjis', { iconvLite });
    expect(sjis.name).toBe('sjis');
    expect(sjis.encode('日本語')).toEqual(Buffer.from('93fa967b8cea', 'hex'));
    expect(sjis.decode(Buffer.from('93fa967b8cea', 'hex'))).toBe('日本語');
  });

  it('without iconv-lite, ECHARSET names the package and the codec option', () => {
    for (const iconvLite of [undefined, () => undefined]) {
      const error = thrown(() => resolveCharset('sjis', { iconvLite }));
      expect(error.code).toBe('ECHARSET');
      expect(error.message).toMatch(/sjis needs the optional package iconv-lite/);
      expect(error.message).toContain('npm install iconv-lite');
      expect(error.message).toContain('codec option');
    }
  });

  it('a charset with no codec is ECHARSET, saying why where iconv-lite’s would mislead', () => {
    const unknown = thrown(() => resolveCharset('bogus', { iconvLite }));
    expect(unknown.code).toBe('ECHARSET');
    expect(unknown.message).toBe(
      'the driver has no codec for the charset bogus: pass one with the codec option',
    );
    const cp932 = thrown(() => resolveCharset('cp932', { iconvLite }));
    expect(cp932.code).toBe('ECHARSET');
    expect(cp932.message).toContain('reads 0x7E as ‾');
    // A hook can still provide one.
    const mine = tableCodec({ a: 0x61 });
    expect(resolveCharset('cp932', { hook: () => mine }).decode(Buffer.from('a'))).toBe('a');
  });
});

describe('a codec that is not built in', () => {
  it('refuses text that does not come back from its bytes, naming the first such character', () => {
    // iconv-lite puts `?` for what Shift-JIS can't hold.
    const sjis = resolveCharset('sjis', { iconvLite });
    const error = thrown(() => sjis.encode("select '日本€'"));
    expect(error.code).toBe('ECHARSET');
    expect(error.message).toBe("U+20AC can't be sent in the session charset sjis");
    // A `?` that was written is fine.
    expect(sjis.encode('?')).toEqual(Buffer.from('?'));
  });

  it('turns whatever the codec throws into ECHARSET, with the cause', () => {
    const charset = codecCharset('mine', tableCodec({ a: 0x61 }));
    const encode = thrown(() => charset.encode('ab'));
    expect(encode.code).toBe('ECHARSET');
    expect(encode.message).toBe('the charset mine failed in its codec, encoding: no b');
    expect(encode.cause).toBeInstanceOf(Error);
    const broken = codecCharset('broken', {
      encode: () => Buffer.from('x'),
      decode: () => {
        throw new TypeError('bad bytes');
      },
    });
    const decode = thrown(() => broken.decode(Buffer.from('x')));
    expect(decode.code).toBe('ECHARSET');
    expect(decode.message).toBe('the charset broken failed in its codec, decoding: bad bytes');
  });

  it('refuses a codec that returns the wrong kind of value', () => {
    const charset = codecCharset('odd', {
      encode: () => 'abc' as unknown as Uint8Array,
      decode: () => 42 as unknown as string,
    });
    expect(thrown(() => charset.encode('abc')).message).toBe(
      'the charset odd failed in its codec, encoding: no bytes came back',
    );
    expect(thrown(() => charset.decode(Buffer.from('abc'))).message).toBe(
      'the charset odd failed in its codec, decoding: no string came back',
    );
  });

  it('takes a Uint8Array as well as a Buffer, without copying it', () => {
    const backing = new Uint8Array([0, 0x61, 0x62, 0]);
    const charset = codecCharset('view', {
      encode: () => backing.subarray(1, 3),
      decode: (bytes) => Buffer.from(bytes).toString('latin1'),
    });
    const bytes = charset.encode('ab');
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect(bytes).toEqual(Buffer.from('ab'));
    expect(bytes.buffer).toBe(backing.buffer);
  });
});

describe('iconv-lite', () => {
  it('has every encoding the table names', () => {
    for (const [ase, encoding] of ICONV_LITE_ENCODINGS) {
      expect(iconv.encodingExists(encoding), `${ase} → ${encoding}`).toBe(true);
    }
  });

  it('is never asked for a built-in charset, or one its namesake would get wrong', () => {
    for (const name of [...ICONV_LITE_MISMATCHES.keys(), ...TABLE_CHARSETS, 'utf8', 'iso_1']) {
      expect(ICONV_LITE_ENCODINGS.has(name), name).toBe(false);
      expect(iconvLiteCodecs(iconv)(name), name).toBeUndefined();
    }
  });

  // What iconv-lite encodes beyond ASE's charset, ASE stores as U+FFFD
  // without a word (LIVE): refused instead.
  it.each([
    ['eucksc', '한국어', '똠', 'U+B620'],
    ['eucgb', '中文简体字', '€', 'U+20AC'],
    ['big5', '中文繁體字 €', '㗎', 'U+35CE'],
    ['big5', '臺灣', '碁', 'U+7881'],
    ['eucjis', '日本語 ｶﾀｶﾅ', '丂', 'U+4E02'],
    ['deckanji', '日本語', 'ｶ', 'U+FF76'],
  ])('%s: sends %s, refuses %s', (name, fine, outside, code) => {
    const charset = resolveCharset(name, { iconvLite });
    expect(charset.decode(charset.encode(fine))).toBe(fine);
    const error = thrown(() => charset.encode(`${fine}${outside}`));
    expect(error.code).toBe('ECHARSET');
    expect(error.message).toBe(`${code} can't be sent in the session charset ${name}`);
  });

  it('keeps a U+FEFF that starts a value: it is data, not a byte-order mark', () => {
    const gb18030 = iconvLiteCodecs(iconv)('gb18030');
    expect(gb18030?.decode(Buffer.from('8431953361', 'hex'))).toBe('﻿a');
  });

  it('is loaded by the driver when installed (it is a dev dependency here)', () => {
    const codecs = loadIconvLite();
    expect(codecs?.('sjis')?.decode(Buffer.from('93fa', 'hex'))).toBe('日');
    expect(loadIconvLite()).toBe(codecs);
  });
});

describe('charsetResolver', () => {
  it('resolves each name once, whatever its case', () => {
    let asked = 0;
    const resolve = charsetResolver(() => {
      asked++;
      return undefined;
    }, iconvLite);
    const sjis = resolve('SJIS');
    expect(resolve('sjis')).toBe(sjis);
    expect(resolve('utf8')).toBe(DEFAULT_CHARSET);
    expect(asked).toBe(2);
  });

  it('loads iconv-lite only when a charset needs it', () => {
    let loads = 0;
    const resolve = charsetResolver(undefined, () => {
      loads++;
      return undefined;
    });
    resolve('utf8');
    resolve('iso_1');
    resolve('cp850');
    expect(loads).toBe(0);
    expect(thrown(() => resolve('sjis')).code).toBe('ECHARSET');
    expect(loads).toBe(1);
  });
});

describe('quoteIdentifier', () => {
  it('brackets a name and doubles any closing bracket', () => {
    expect(quoteIdentifier('ase_node_test')).toBe('[ase_node_test]');
    expect(quoteIdentifier('my db')).toBe('[my db]');
    expect(quoteIdentifier('a]b]]')).toBe('[a]]b]]]]]');
  });
});
