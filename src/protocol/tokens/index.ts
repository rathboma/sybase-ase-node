// Token codes, their names, and how long each token is
// (docs/protocol/03-commands-and-tokens.md §1.2-1.3). The token byte itself
// says how to find the end of the token, so this one rule serves both the
// decoders and the skipping of tokens we have no decoder for.

/** Token codes from the master table (03 §1.3), including obsolete and client-only ones. */
export const TokenCode = {
  CURDECLARE3: 0x10,
  PARAMFMT2: 0x20,
  LANGUAGE: 0x21,
  ORDERBY2: 0x22,
  CURDECLARE2: 0x23,
  COLFMTOLD: 0x2a,
  DEBUGCMD: 0x60,
  ROWFMT2: 0x61,
  DYNAMIC2: 0x62,
  OPTIONCMD2: 0x63,
  MSG: 0x65,
  LOGOUT: 0x71,
  OFFSET: 0x78,
  RETURNSTATUS: 0x79,
  PROCID: 0x7c,
  CURCLOSE: 0x80,
  CURDELETE: 0x81,
  CURFETCH: 0x82,
  CURINFO: 0x83,
  CUROPEN: 0x84,
  CURUPDATE: 0x85,
  CURDECLARE: 0x86,
  CURINFO2: 0x87,
  CURINFO3: 0x88,
  COLNAME: 0xa0,
  COLFMT: 0xa1,
  EVENTNOTICE: 0xa2,
  TABNAME: 0xa4,
  COLINFO: 0xa5,
  OPTIONCMD: 0xa6,
  ALTNAME: 0xa7,
  ALTFMT: 0xa8,
  ORDERBY: 0xa9,
  ERROR: 0xaa,
  INFO: 0xab,
  RETURNVALUE: 0xac,
  LOGINACK: 0xad,
  CONTROL: 0xae,
  ALTCONTROL: 0xaf,
  KEY: 0xca,
  ROW: 0xd1,
  ALTROW: 0xd3,
  PARAMS: 0xd7,
  RPC: 0xe0,
  CAPABILITY: 0xe2,
  ENVCHANGE: 0xe3,
  EED: 0xe5,
  DBRPC: 0xe6,
  DYNAMIC: 0xe7,
  DBRPC2: 0xe8,
  PARAMFMT: 0xec,
  ROWFMT: 0xee,
  DONE: 0xfd,
  DONEPROC: 0xfe,
  DONEINPROC: 0xff,
} as const;

export type TokenName = keyof typeof TokenCode;

const NAMES: ReadonlyMap<number, TokenName> = new Map(
  Object.entries(TokenCode).map(([name, code]) => [code, name as TokenName]),
);

/** The token's name from the master table, or its code in hex (`TOKEN_0x3c`) if it has none. */
export function tokenName(code: number): string {
  return NAMES.get(code) ?? `TOKEN_0x${code.toString(16).padStart(2, '0')}`;
}

/**
 * How to find a token's end, given its code (03 §1.2):
 *
 * - `fixed`: the body after the token byte is always `size` bytes.
 * - `prefix`: a length of `size` bytes (in the session byte order) follows
 *   the token byte and gives the body's length.
 * - `none`: no length at all. The current format token describes the body
 *   (ROWFMT for ROW and KEY, PARAMFMT for PARAMS, ALTFMT for ALTROW), so a
 *   token of this kind can be read only by its decoder, never skipped.
 */
export type TokenLength =
  | { readonly kind: 'fixed'; readonly size: 1 | 2 | 4 | 8 }
  | { readonly kind: 'prefix'; readonly size: 1 | 2 | 4 }
  | { readonly kind: 'none' };

const FIXED: readonly TokenLength[] = ([1, 2, 4, 8] as const).map((size) =>
  Object.freeze({ kind: 'fixed', size }),
);
const PREFIX_U8: TokenLength = Object.freeze({ kind: 'prefix', size: 1 });
const PREFIX_U16: TokenLength = Object.freeze({ kind: 'prefix', size: 2 });
const PREFIX_U32: TokenLength = Object.freeze({ kind: 'prefix', size: 4 });
const NONE: TokenLength = Object.freeze({ kind: 'none' });

// The classes are disjoint, so the order of the tests doesn't matter (03 §1.2).
function classify(code: number): TokenLength | undefined {
  // CURDECLARE3 has a 4-byte length although its bits say "undefined".
  if (code === TokenCode.CURDECLARE3) return PREFIX_U32;
  // 110x xxxx
  if ((code & 0xe0) === 0xc0) return NONE;
  // xx11 SSxx: 1, 2, 4 or 8 bytes for SS = 0-3
  if ((code & 0x30) === 0x30) return FIXED[(code >> 2) & 3];
  // 1000 xxxx, 1010 xxxx, 1110 xxxx
  const high = code & 0xf0;
  if (high === 0x80 || high === 0xa0 || high === 0xe0) return PREFIX_U16;
  // 0010 00xx, 0110 00xx
  const group = code & 0xfc;
  if (group === 0x20 || group === 0x60) return PREFIX_U32;
  // 0010 01xx, 0010 10xx, 0110 01xx, 0110 10xx
  if (group === 0x24 || group === 0x28 || group === 0x64 || group === 0x68) return PREFIX_U8;
  return undefined;
}

const LENGTHS: readonly (TokenLength | undefined)[] = Array.from({ length: 256 }, (_, code) =>
  classify(code),
);

/**
 * How long the token with this code is, or `undefined` for a byte that is
 * no token at all (a protocol error: there's no finding the next token).
 */
export function tokenLength(code: number): TokenLength | undefined {
  return LENGTHS[code];
}
