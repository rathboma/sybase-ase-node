// Loads the optional peer dependency iconv-lite the first time a charset
// needs it (D13, D34), synchronously, as a CHARSET ENVCHANGE is applied
// while its response is being decoded. Kept out of src/charset, which does
// no I/O. A bundled app where this can't find it passes
// `iconvLiteCodecs(iconv)` as the `codec` option instead.

import { createRequire } from 'node:module';
import { type IconvLite, iconvLiteCodecs } from '../charset/iconv-lite.ts';
import type { CodecHook } from '../charset/index.ts';
import { AseError } from '../errors.ts';
import { errorMessage } from '../util.ts';

/** `null` once iconv-lite turned out not to be installed. */
let loaded: CodecHook | null | undefined;

/**
 * iconv-lite's codecs, or `undefined` when it isn't installed. Throws
 * `ECHARSET` when it is but fails to load.
 */
export function loadIconvLite(): CodecHook | undefined {
  if (loaded === undefined) {
    try {
      const iconv = createRequire(import.meta.url)('iconv-lite') as IconvLite;
      loaded = iconvLiteCodecs(iconv);
    } catch (error) {
      if (!isMissing(error)) {
        const reason = errorMessage(error);
        throw new AseError('ECHARSET', `iconv-lite failed to load: ${reason}`, { cause: error });
      }
      loaded = null;
    }
  }
  return loaded ?? undefined;
}

/** iconv-lite itself is missing, not a module it needs. */
function isMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND' &&
    error.message.includes("'iconv-lite'")
  );
}
