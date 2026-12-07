// Single-byte charsets from ASE's own tables (./ase-tables.ts, recorded
// from the server): text reads and writes exactly as ASE converts it, so a
// value is the same whether the server converts it to utf8 or the driver
// from the server's charset (02 §5.4, D34). Built in: no iconv-lite.

import { HIGH_HALVES, LOW_EXCEPTIONS } from './ase-tables.ts';
import { unrepresentable } from './errors.ts';
import type { Charset } from './index.ts';

const NONE = 0xfffd;

/**
 * The ASE charsets with a table: for the tests, which check it against
 * the recorded fixtures.
 *
 * @internal
 */
export const TABLE_CHARSETS: ReadonlySet<string> = new Set(HIGH_HALVES.keys());

/** The charset with ASE's table for `name`, or `undefined` when there is none. */
export function tableCharset(name: string): Charset | undefined {
  const high = HIGH_HALVES.get(name);
  if (high === undefined) return undefined;
  // Byte → UTF-16 code unit: every character is in the BMP.
  const decoding = new Uint16Array(256);
  for (let byte = 0; byte < 0x80; byte++) decoding[byte] = byte;
  for (const [byte, char] of LOW_EXCEPTIONS.get(name) ?? []) decoding[byte] = char.charCodeAt(0);
  for (let i = 0; i < 0x80; i++) decoding[0x80 + i] = high.charCodeAt(i);
  // Code unit → byte, for the characters ASE has a byte for.
  const encoding = new Map<number, number>();
  decoding.forEach((unit, byte) => {
    if (unit !== NONE) encoding.set(unit, byte);
  });
  return Object.freeze({
    name,
    encode(text: string): Buffer {
      const bytes = Buffer.allocUnsafe(text.length);
      for (let i = 0; i < text.length; i++) {
        const byte = encoding.get(text.charCodeAt(i));
        if (byte === undefined)
          throw unrepresentable(name, String.fromCodePoint(text.codePointAt(i) ?? 0));
        bytes[i] = byte;
      }
      return bytes;
    },
    decode(bytes: Buffer): string {
      let text = '';
      // In slices, as String.fromCharCode takes its units as arguments.
      for (let at = 0; at < bytes.length; at += 4096) {
        const end = Math.min(at + 4096, bytes.length);
        const units = new Array<number>(end - at);
        for (let i = at; i < end; i++) units[i - at] = decoding[bytes[i] ?? 0] ?? NONE;
        text += String.fromCharCode(...units);
      }
      return text;
    },
  });
}
