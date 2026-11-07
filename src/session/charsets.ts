// The charsets of a session: each ASE name resolved once (the `codec`
// hook, the built-in codecs, then iconv-lite, src/charset), as the
// session switches back and forth with `set char_convert`.

import { type Charset, type CodecHook, resolveCharset } from '../charset/index.ts';
import { loadIconvLite } from './iconv-lite.ts';

/** The charset with an ASE name, whatever its case. Throws `ECHARSET` when there is no codec for it. */
export type CharsetResolver = (name: string) => Charset;

export function charsetResolver(
  hook: CodecHook | undefined,
  iconvLite: () => CodecHook | undefined = loadIconvLite,
): CharsetResolver {
  const resolved = new Map<string, Charset>();
  return (name) => {
    const key = name.toLowerCase();
    let charset = resolved.get(key);
    if (charset === undefined) {
      charset = resolveCharset(key, { hook, iconvLite });
      resolved.set(key, charset);
    }
    return charset;
  };
}
