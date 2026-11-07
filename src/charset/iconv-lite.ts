// iconv-lite, the optional peer dependency for the charsets that aren't
// built in (D13, D34). ASE names are never passed to it as they are: some
// are iconv-lite aliases of other charsets (`greek8` is ISO 8859-7 there,
// HP Greek-8 in ASE, 02 §5.4). Each entry below was checked against ASE's
// own conversion (LIVE, 15.7 utf8 server): every byte of the single-byte
// charsets, sample text and the JIS/Microsoft variants of the multi-byte
// ones. The differences that remain are listed in 02 §5.4.

import type { CodecHook } from './index.ts';

/** What the driver needs of iconv-lite (0.6 and 0.7 both have it). */
export interface IconvLite {
  encode(text: string, encoding: string): Buffer;
  decode(bytes: Buffer, encoding: string, options?: { stripBOM?: boolean }): string;
}

/** ASE charset name → iconv-lite encoding name (02 §5.4). */
export const ICONV_LITE_ENCODINGS: ReadonlyMap<string, string> = new Map([
  // Single-byte. Byte for byte the same as ASE's tables, but for bytes
  // one of the two has no character for (in cp1255 and cp1256 iconv-lite
  // has Microsoft's later additions)...
  ['cp437', 'cp437'],
  ['cp850', 'cp850'],
  ['cp858', 'cp858'],
  ['cp860', 'cp860'],
  ['cp864', 'cp864'],
  ['cp866', 'cp866'],
  ['cp874', 'cp874'],
  ['cp1250', 'cp1250'],
  ['cp1251', 'cp1251'],
  ['cp1252', 'cp1252'],
  ['cp1253', 'cp1253'],
  ['cp1254', 'cp1254'],
  ['cp1255', 'cp1255'],
  ['cp1256', 'cp1256'],
  ['cp1257', 'cp1257'],
  ['cp1258', 'cp1258'],
  ['iso15', 'iso885915'],
  ['iso88592', 'iso88592'],
  ['iso88595', 'iso88595'],
  ['iso88596', 'iso88596'],
  ['iso88597', 'iso88597'],
  ['iso88598', 'iso88598'],
  ['iso88599', 'iso88599'],
  ['koi8', 'koi8r'],
  ['mac_cyr', 'maccyrillic'],
  ['mac_ee', 'maccenteuro'],
  ['roman8', 'hproman8'],
  ['tis620', 'tis620'],
  // ...and these, which differ from ASE in a few symbols: box drawing,
  // marks, Ω (02 §5.4).
  ['cp852', 'cp852'],
  ['cp855', 'cp855'],
  ['cp857', 'cp857'],
  ['cp869', 'cp869'],
  ['mac', 'macintosh'],
  ['macturk', 'macturkish'],
  // Multi-byte. ASE's sjis is Microsoft's mapping, like iconv-lite's;
  // ASE's cp932 is JIS's for a few symbols (02 §5.4).
  ['sjis', 'shiftjis'],
  ['cp932', 'cp932'],
  ['eucjis', 'eucjp'],
  // EUC-JP without the half-width katakana and IBM extensions.
  ['deckanji', 'eucjp'],
  // GB 2312 (EUC-CN), a subset of GBK.
  ['eucgb', 'gbk'],
  ['cp936', 'cp936'],
  ['gb18030', 'gb18030'],
  // iconv-lite's big5 includes HKSCS; ASE's doesn't, so decoding is fine.
  ['big5', 'big5'],
  ['big5hk', 'big5hkscs'],
  ['cp950', 'cp950'],
  // iconv-lite's euckr is UHC (cp949), a superset of ASE's.
  ['eucksc', 'euckr'],
  ['cp949', 'cp949'],
]);

/** ASE charsets iconv-lite has no codec for, though a namesake may exist: why. */
export const ICONV_LITE_MISMATCHES: ReadonlyMap<string, string> = new Map([
  ['greek8', "ASE's greek8 is HP Greek-8; iconv-lite's is ISO 8859-7"],
  ['turkish8', "ASE's turkish8 is HP Turkish-8; iconv-lite's is ISO 8859-9"],
  ['macgrk2', "iconv-lite's macgreek differs from ASE's macgrk2 in 42 places"],
  ['mac_euro', "iconv-lite's macintosh has ¤ where ASE's mac_euro has €"],
  ['roman9', 'iconv-lite has no HP Roman-9'],
  ['kz1048', 'iconv-lite has no KZ-1048'],
  ['euccns', 'iconv-lite has no EUC-TW'],
]);

/**
 * Codecs from iconv-lite for the ASE charsets it covers
 * ({@link ICONV_LITE_ENCODINGS}). The driver loads iconv-lite itself
 * when a charset needs it; pass this as the `codec` option where it
 * can't (a bundled app): `codec: iconvLiteCodecs(iconv)`.
 */
export function iconvLiteCodecs(iconv: IconvLite): CodecHook {
  return (charset) => {
    const encoding = ICONV_LITE_ENCODINGS.get(charset.toLowerCase());
    if (encoding === undefined) return undefined;
    return {
      encode: (text) => iconv.encode(text, encoding),
      // A U+FEFF that starts a value is data, not a byte-order mark.
      decode: (bytes) =>
        iconv.decode(
          Buffer.isBuffer(bytes)
            ? bytes
            : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length),
          encoding,
          {
            stripBOM: false,
          },
        ),
    };
  };
}
