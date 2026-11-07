// The error for text a charset can't hold.

import { AseError } from '../errors.ts';

/** `ECHARSET` naming the first character of the text the charset can't hold, when known. */
export function unrepresentable(charset: string, char: string | undefined): AseError {
  if (char === undefined) {
    return new AseError('ECHARSET', `the text can't be sent in the session charset ${charset}`);
  }
  const code = char.codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0');
  return new AseError('ECHARSET', `U+${code} can't be sent in the session charset ${charset}`);
}
