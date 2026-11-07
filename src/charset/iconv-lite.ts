// iconv-lite, the optional peer dependency for ASE's multi-byte charsets
// (D13, D34); the single-byte ones are built in from ASE's own tables
// (./single-byte.ts). ASE names are never passed to it as they are. Each
// entry was checked against ASE's own conversion (LIVE, 15.7 utf8 server):
// sample text, and the bytes where the JIS and Microsoft mappings differ.
// Where iconv-lite's table is a superset of ASE's, encoding refuses the
// codes outside ASE's, which ASE would store as U+FFFD without a word
// (LIVE): the multi-byte checks below. Differences are in 02 §5.4.

import { unrepresentable } from './errors.ts';
import type { CodecHook } from './index.ts';

/** What the driver needs of iconv-lite (0.6 and 0.7 both have it). */
export interface IconvLite {
  encode(text: string, encoding: string): Buffer;
  decode(bytes: Buffer, encoding: string, options?: { stripBOM?: boolean }): string;
}

/** Whether ASE's table has every code in `bytes` (iconv-lite's encoding of some text). */
type Repertoire = (bytes: Buffer) => boolean;

/** EUC with only two-byte codes in 0xA1-0xFE, and SS2 half-width katakana if `kana`. */
function euc(kana: boolean): Repertoire {
  return (bytes) => {
    for (let i = 0; i < bytes.length; i++) {
      const lead = bytes[i] ?? 0;
      if (lead < 0x80) continue;
      const trail = bytes[++i] ?? 0;
      if (kana && lead === 0x8e) {
        if (trail < 0xa1 || trail > 0xdf) return false;
      } else if (lead < 0xa1 || lead > 0xfe || trail < 0xa1 || trail > 0xfe) {
        return false;
      }
    }
    return true;
  };
}

/**
 * Big5 as ASE has it (LIVE): the standard symbols and hanzi, and the euro
 * at 0xA3E1; not the ETEN or HKSCS extensions iconv-lite adds.
 */
const big5: Repertoire = (bytes) => {
  for (let i = 0; i < bytes.length; i++) {
    const lead = bytes[i] ?? 0;
    if (lead < 0x80) continue;
    const code = (lead << 8) | (bytes[++i] ?? 0);
    const standard =
      (code >= 0xa140 && code <= 0xa3bf) ||
      code === 0xa3e1 ||
      (code >= 0xa440 && code <= 0xc67e) ||
      (code >= 0xc940 && code <= 0xf9d5);
    if (!standard) return false;
  }
  return true;
};

/** ASE charset name → iconv-lite encoding, and what of it ASE has when less (02 §5.4). */
const ENCODINGS: ReadonlyMap<string, { encoding: string; repertoire?: Repertoire }> = new Map([
  // ASE's sjis is Microsoft's mapping, NEC and IBM extensions included, as iconv-lite's.
  ['sjis', { encoding: 'shiftjis' }],
  // No JIS X 0212 (the three-byte 0x8F codes).
  ['eucjis', { encoding: 'eucjp', repertoire: euc(true) }],
  // EUC-JP without half-width katakana and extensions.
  ['deckanji', { encoding: 'eucjp', repertoire: euc(false) }],
  // GB 2312 (EUC-CN); iconv-lite's is GBK, which also encodes €.
  ['eucgb', { encoding: 'gbk', repertoire: euc(false) }],
  ['cp936', { encoding: 'cp936' }],
  ['gb18030', { encoding: 'gb18030' }],
  ['big5', { encoding: 'big5', repertoire: big5 }],
  ['big5hk', { encoding: 'big5hkscs' }],
  ['cp950', { encoding: 'cp950' }],
  // KS X 1001 (EUC-KR); iconv-lite's is UHC, which also has 똠.
  ['eucksc', { encoding: 'euckr', repertoire: euc(false) }],
  ['cp949', { encoding: 'cp949' }],
]);

/** ASE charset name → iconv-lite encoding name. */
export const ICONV_LITE_ENCODINGS: ReadonlyMap<string, string> = new Map(
  [...ENCODINGS].map(([name, { encoding }]) => [name, encoding]),
);

/** ASE charsets with neither a built-in table nor an iconv-lite codec: why. */
export const ICONV_LITE_MISMATCHES: ReadonlyMap<string, string> = new Map([
  [
    'cp932',
    "ASE's cp932 maps 〜 ‖ − ¬ as JIS does and reads 0x7E as ‾; iconv-lite's is Microsoft's, as ASE's sjis is",
  ],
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
    const name = charset.toLowerCase();
    const entry = ENCODINGS.get(name);
    if (entry === undefined) return undefined;
    const { encoding, repertoire } = entry;
    return {
      encode(text) {
        const bytes = iconv.encode(text, encoding);
        if (repertoire !== undefined && !repertoire(bytes)) {
          const outside = [...text].find((char) => !repertoire(iconv.encode(char, encoding)));
          throw unrepresentable(name, outside);
        }
        return bytes;
      },
      // A U+FEFF that starts a value is data, not a byte-order mark.
      decode: (bytes) =>
        iconv.decode(
          Buffer.isBuffer(bytes)
            ? bytes
            : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length),
          encoding,
          { stripBOM: false },
        ),
    };
  };
}
