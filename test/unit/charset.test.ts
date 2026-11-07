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
  codecCharset,
  DEFAULT_CHARSET,
  resolveCharset,
} from '../../src/charset/index.ts';
import { charsetResolver } from '../../src/session/charsets.ts';
import { loadIconvLite } from '../../src/session/iconv-lite.ts';
import { quoteIdentifier } from '../../src/sql/identifier.ts';

const iconv = createRequire(import.meta.url)('iconv-lite') as IconvLite & {
  encodingExists(name: string): boolean;
};
const iconvLite = (): ReturnType<typeof iconvLiteCodecs> => iconvLiteCodecs(iconv);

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
  it('are utf8, the default, iso_1, ascii_8 and ascii_7, whatever the case', () => {
    expect(DEFAULT_CHARSET.name).toBe('utf8');
    expect(builtInCharset('UTF8')).toBe(DEFAULT_CHARSET);
    expect(builtInCharset('iso_1')?.name).toBe('iso_1');
    expect(builtInCharset('ASCII_8')?.name).toBe('ascii_8');
    expect(builtInCharset('ascii_7')?.name).toBe('ascii_7');
    expect(builtInCharset('cp850')).toBeUndefined();
  });

  it('convert both ways', () => {
    const utf8 = DEFAULT_CHARSET;
    expect(utf8.encode('é€')).toEqual(Buffer.from([0xc3, 0xa9, 0xe2, 0x82, 0xac]));
    expect(utf8.decode(Buffer.from([0xc3, 0xa9]))).toBe('é');
    for (const name of ['iso_1', 'ascii_8']) {
      const charset = builtInCharset(name);
      expect(charset?.encode('café\xff')).toEqual(Buffer.from('café\xff', 'latin1'));
      // ISO 8859-1: 0x80 is U+0080, where windows-1252 has €.
      expect(charset?.decode(Buffer.from([0x63, 0xe9, 0x80]))).toBe('cé\x80');
    }
    expect(builtInCharset('ascii_7')?.encode('cafe')).toEqual(Buffer.from('cafe'));
  });

  it.each([
    ['iso_1', '5 €', 'U+20AC'],
    ['ascii_8', '中', 'U+4E2D'],
    ['ascii_7', 'café', 'U+00E9'],
    ['iso_1', 'a😀', 'U+1F600'],
  ])('%s refuses %s with ECHARSET', (name, text, code) => {
    const error = thrown(() => builtInCharset(name)?.encode(text));
    expect(error.code).toBe('ECHARSET');
    expect(error.message).toContain(code);
    expect(error.message).toContain(name);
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
    // `undefined` leaves it to the driver.
    expect(resolveCharset('utf8', { hook })).toBe(DEFAULT_CHARSET);
    expect(asked).toEqual(['iso_1', 'utf8']);
  });

  it('takes iconv-lite’s codec for the ASE names it covers', () => {
    const cp850 = resolveCharset('cp850', { iconvLite });
    expect(cp850.name).toBe('cp850');
    expect(cp850.decode(Buffer.from([0x63, 0x82]))).toBe('cé');
    expect(cp850.encode('cé')).toEqual(Buffer.from([0x63, 0x82]));
    const sjis = resolveCharset('sjis', { iconvLite });
    expect(sjis.encode('日本語')).toEqual(Buffer.from('93fa967b8cea', 'hex'));
    expect(sjis.decode(Buffer.from('93fa967b8cea', 'hex'))).toBe('日本語');
  });

  it('without iconv-lite, ECHARSET names the package and the codec option', () => {
    for (const iconvLite of [undefined, () => undefined]) {
      const error = thrown(() => resolveCharset('cp850', { iconvLite }));
      expect(error.code).toBe('ECHARSET');
      expect(error.message).toMatch(/cp850 needs the optional package iconv-lite/);
      expect(error.message).toContain('npm install iconv-lite');
      expect(error.message).toContain('codec option');
    }
  });

  it('a charset iconv-lite has no codec for is ECHARSET, saying why where a namesake misleads', () => {
    const unknown = thrown(() => resolveCharset('bogus', { iconvLite }));
    expect(unknown.code).toBe('ECHARSET');
    expect(unknown.message).toBe(
      'the driver has no codec for the charset bogus: pass one with the codec option',
    );
    const greek8 = thrown(() => resolveCharset('greek8', { iconvLite }));
    expect(greek8.code).toBe('ECHARSET');
    expect(greek8.message).toContain('HP Greek-8');
    // A hook can still provide one.
    const hp = tableCodec({ α: 0xe1 });
    expect(resolveCharset('greek8', { hook: () => hp }).decode(Buffer.from([0xe1]))).toBe('α');
  });
});

describe('a codec that is not built in', () => {
  it('refuses text that does not come back from its bytes, naming the first such character', () => {
    // iconv-lite puts `?` for what cp850 can't hold.
    const cp850 = resolveCharset('cp850', { iconvLite });
    const error = thrown(() => cp850.encode("select 'é€'"));
    expect(error.code).toBe('ECHARSET');
    expect(error.message).toBe("U+20AC can't be sent in the session charset cp850");
    // A `?` that was written is fine.
    expect(cp850.encode('?')).toEqual(Buffer.from('?'));
  });

  it('turns whatever the codec throws into ECHARSET, with the cause', () => {
    const charset = codecCharset('mine', tableCodec({ a: 0x61 }));
    const encode = thrown(() => charset.encode('ab'));
    expect(encode.code).toBe('ECHARSET');
    expect(encode.message).toBe('the codec for mine failed to encode: no b');
    expect(encode.cause).toBeInstanceOf(Error);
    const broken = codecCharset('broken', {
      encode: () => Buffer.from('x'),
      decode: () => {
        throw new TypeError('bad bytes');
      },
    });
    const decode = thrown(() => broken.decode(Buffer.from('x')));
    expect(decode.code).toBe('ECHARSET');
    expect(decode.message).toBe('the codec for broken failed to decode: bad bytes');
  });

  it('refuses a codec that returns the wrong kind of value', () => {
    const charset = codecCharset('odd', {
      encode: () => 'abc' as unknown as Uint8Array,
      decode: () => 42 as unknown as string,
    });
    expect(thrown(() => charset.encode('abc')).message).toBe(
      'the codec for odd failed to encode: it returned no bytes',
    );
    expect(thrown(() => charset.decode(Buffer.from('abc'))).message).toBe(
      'the codec for odd failed to decode: it returned no string',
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

  it('is never asked for a charset its namesake would get wrong, or a built-in one', () => {
    for (const name of [...ICONV_LITE_MISMATCHES.keys(), 'utf8', 'iso_1', 'ascii_8', 'ascii_7']) {
      expect(ICONV_LITE_ENCODINGS.has(name), name).toBe(false);
      expect(iconvLiteCodecs(iconv)(name), name).toBeUndefined();
    }
  });

  it('keeps a U+FEFF that starts a value: it is data, not a byte-order mark', () => {
    const gb18030 = iconvLiteCodecs(iconv)('gb18030');
    expect(gb18030?.decode(Buffer.from('8431953361', 'hex'))).toBe('﻿a');
  });

  it('is loaded by the driver when installed (it is a dev dependency here)', () => {
    const codecs = loadIconvLite();
    expect(codecs?.('cp850')?.decode(Buffer.from([0x82]))).toBe('é');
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
    const cp850 = resolve('CP850');
    expect(resolve('cp850')).toBe(cp850);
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
    expect(loads).toBe(0);
    expect(thrown(() => resolve('cp850')).code).toBe('ECHARSET');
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
