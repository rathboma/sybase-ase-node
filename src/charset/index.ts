// The session character set: how the text in tokens and requests is
// encoded (docs/protocol/01 §6.3, 02 §5). The login asks for utf8, which
// ASE converts to from any server charset (D3); a server that refuses
// leaves the session in its own charset. Only utf8 and iso_1 are built in
// so far; M4.3 adds the others and a codec hook.

import { AseError } from '../errors.ts';

export interface Charset {
  /** The ASE name, as ENVCHANGE reports it. */
  readonly name: string;
  /** Throws `ECHARSET` for text the charset can't hold. */
  encode(text: string): Buffer;
  decode(bytes: Buffer): string;
}

const UTF8: Charset = Object.freeze({
  name: 'utf8',
  encode: (text: string) => Buffer.from(text, 'utf8'),
  decode: (bytes: Buffer) => bytes.toString('utf8'),
});

const ISO_1: Charset = Object.freeze({
  name: 'iso_1',
  encode(text: string): Buffer {
    const outside = /[^\0-\xff]/.exec(text);
    if (outside !== null) {
      const code = outside[0].codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0');
      throw new AseError('ECHARSET', `U+${code} can't be sent in the session charset iso_1`);
    }
    return Buffer.from(text, 'latin1');
  },
  decode: (bytes: Buffer) => bytes.toString('latin1'),
});

const CHARSETS: ReadonlyMap<string, Charset> = new Map([
  ['utf8', UTF8],
  ['iso_1', ISO_1],
]);

/** The charset the login asks for (D3), and the one text is read in until the server says otherwise. */
export const DEFAULT_CHARSET: Charset = UTF8;

/** The charset with this ASE name, or `undefined` when the driver can't convert it yet. */
export function charsetFor(name: string): Charset | undefined {
  return CHARSETS.get(name.toLowerCase());
}
