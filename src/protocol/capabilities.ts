// The capability bits the client sends after the login record, and what the
// server's echo means (docs/protocol/01 §5, 02 §6, PLAN D14).

import type { ByteOrder } from './bytes/byte-reader.ts';
import { ByteWriter } from './bytes/byte-writer.ts';
import { CapabilityKind, type CapabilityToken } from './tokens/capability.ts';
import { TokenCode } from './tokens/index.ts';

/**
 * Request bits (kind 1): "I want to use, or can accept, this". The server
 * clears the ones it won't do. Names follow go-dblib without the `TDS_`
 * prefix; meanings and live behaviour are in 01 §5.2. Bits 56, 60 and 88
 * are reserved.
 */
export const RequestCapability = {
  REQ_LANG: 1,
  REQ_RPC: 2,
  REQ_EVT: 3,
  /** Several commands per request. ASE clears it; batches work regardless. */
  REQ_MSTMT: 4,
  REQ_BCP: 5,
  REQ_CURSOR: 6,
  REQ_DYNF: 7,
  REQ_MSG: 8,
  /** RPCs as `TDS_DBRPC` + PARAMFMT/PARAMS. */
  REQ_PARAM: 9,
  DATA_INT1: 10,
  DATA_INT2: 11,
  DATA_INT4: 12,
  DATA_BIT: 13,
  DATA_CHAR: 14,
  DATA_VCHAR: 15,
  DATA_BIN: 16,
  DATA_VBIN: 17,
  DATA_MNY8: 18,
  DATA_MNY4: 19,
  DATA_DATE8: 20,
  DATA_DATE4: 21,
  DATA_FLT4: 22,
  DATA_FLT8: 23,
  DATA_NUM: 24,
  DATA_TEXT: 25,
  DATA_IMAGE: 26,
  DATA_DEC: 27,
  DATA_LCHAR: 28,
  DATA_LBIN: 29,
  DATA_INTN: 30,
  DATA_DATETIMEN: 31,
  DATA_MONEYN: 32,
  CSR_PREV: 33,
  CSR_FIRST: 34,
  CSR_LAST: 35,
  CSR_ABS: 36,
  CSR_REL: 37,
  CSR_MULTI: 38,
  /** Expedited attentions as TCP urgent data. Never request it. */
  CON_OOB: 39,
  /** In-band attentions: the cancel we send (01 §10). */
  CON_INBAND: 40,
  CON_LOGICAL: 41,
  PROTO_TEXT: 42,
  PROTO_BULK: 43,
  /** The 5.0 event protocol (`TDS_BUF_URGENT`). Never request it. */
  REQ_URGEVT: 44,
  DATA_SENSITIVITY: 45,
  DATA_BOUNDARY: 46,
  PROTO_DYNAMIC: 47,
  PROTO_DYNPROC: 48,
  DATA_FLTN: 49,
  /** ASE 16 never grants it. */
  DATA_BITN: 50,
  DATA_INT8: 51,
  DATA_VOID: 52,
  DOL_BULK: 53,
  OBJECT_JAVA1: 54,
  OBJECT_CHAR: 55,
  OBJECT_BINARY: 57,
  DATA_COLUMNSTATUS: 58,
  /**
   * Lets the server send ROWFMT2/PARAMFMT2/ORDERBY2 and strings over 255
   * bytes, and us send PARAMFMT2/DYNAMIC2/CURDECLARE2. go-dblib spells it
   * `WIDETABLES`.
   */
  WIDETABLE: 59,
  DATA_UINT2: 61,
  DATA_UINT4: 62,
  DATA_UINT8: 63,
  DATA_UINTN: 64,
  CUR_IMPLICIT: 65,
  /** unichar/univarchar as LONGBINARY with usertype 34/35. */
  DATA_NLBIN: 66,
  IMAGE_NCHAR: 67,
  BLOB_NCHAR_16: 68,
  BLOB_NCHAR_8: 69,
  BLOB_NCHAR_SCSU: 70,
  DATA_DATE: 71,
  DATA_TIME: 72,
  DATA_INTERVAL: 73,
  CSR_SCROLL: 74,
  CSR_SENSITIVE: 75,
  CSR_INSENSITIVE: 76,
  CSR_SEMISENSITIVE: 77,
  CSR_KEYSETDRIVEN: 78,
  /** The server may pick a packet size above the one requested (01 §3). */
  REQ_SRVPKTSIZE: 79,
  DATA_UNITEXT: 80,
  /** Cluster failover. Never request it. */
  CAP_CLUSTERFAILOVER: 81,
  /** Granted, but a SINT1 parameter makes ASE drop the connection (02 §6). Never request it. */
  DATA_SINT1: 82,
  REQ_LARGEIDENT: 83,
  REQ_BLOB_NCHAR_16: 84,
  DATA_XML: 85,
  REQ_CURINFO3: 86,
  REQ_DBRPC2: 87,
  /** Connection migration. Never request it. */
  REQ_MIGRATE: 89,
  MULTI_REQUESTS: 90,
  REQ_OPTIONCMD2: 91,
  REQ_LOGINFO: 92,
  /** bigdatetime/bigtime; needs {@link RequestCapability.DATA_USECS} too. */
  DATA_BIGDATETIME: 93,
  DATA_USECS: 94,
  RPCPARAM_LOB: 95,
  /** Cluster Edition. Never request it. */
  REQ_INSTID: 96,
  /** Cluster Edition. Never request it. */
  REQ_GRID: 97,
  REQ_DYN_BATCH: 98,
  REQ_LANG_BATCH: 99,
  REQ_RPC_BATCH: 100,
  DATA_LOBLOCATOR: 101,
  REQ_ROWCOUNT_FOR_SELECT: 102,
  REQ_LOGPARAMS: 103,
  REQ_DYNAMIC_SUPPRESS_PARAMFMT: 104,
  REQ_READONLY: 105,
  /**
   * On-demand command encryption: turns the ENCRYPT3 password exchange into
   * ENCRYPT4 and pushes RSA key material into every login (01 §7.2). Never
   * request it.
   */
  REQ_COMMAND_ENCRYPTION: 106,
} as const;

/**
 * Response bits (kind 2): "don't send me this". The server clears the ones
 * it won't withhold. Names follow go-dblib without the `TDS_` prefix
 * (01 §5.3). Bit 40 is reserved; 69 and up are left unnamed because the
 * implementations disagree on them (01 §12).
 */
export const ResponseCapability = {
  RES_NOMSG: 1,
  /** `TDS_ERROR`/`TDS_INFO` instead of EED. Never set it: it loses SQLSTATE and login redirection. */
  RES_NOEED: 2,
  RES_NOPARAM: 3,
  DATA_NOINT1: 4,
  DATA_NOINT2: 5,
  DATA_NOINT4: 6,
  DATA_NOBIT: 7,
  DATA_NOCHAR: 8,
  DATA_NOVCHAR: 9,
  DATA_NOBIN: 10,
  DATA_NOVBIN: 11,
  DATA_NOMNY8: 12,
  DATA_NOMNY4: 13,
  DATA_NODATE8: 14,
  DATA_NODATE4: 15,
  DATA_NOFLT4: 16,
  DATA_NOFLT8: 17,
  DATA_NONUM: 18,
  DATA_NOTEXT: 19,
  DATA_NOIMAGE: 20,
  DATA_NODEC: 21,
  DATA_NOLCHAR: 22,
  DATA_NOLBIN: 23,
  DATA_NOINTN: 24,
  DATA_NODATETIMEN: 25,
  DATA_NOMONEYN: 26,
  CON_NOOOB: 27,
  CON_NOINBAND: 28,
  PROTO_NOTEXT: 29,
  PROTO_NOBULK: 30,
  DATA_NOSENSITIVITY: 31,
  DATA_NOBOUNDARY: 32,
  /** No `TDS_DEBUG` tokens. */
  RES_NOTDSDEBUG: 33,
  /** Keep the trailing blanks of nullable char(n) (02 §6). */
  RES_NOSTRIPBLANKS: 34,
  DATA_NOINT8: 35,
  OBJECT_NOJAVA1: 36,
  OBJECT_NOCHAR: 37,
  DATA_NOCOLUMNSTATUS: 38,
  OBJECT_NOBINARY: 39,
  DATA_NOUINT2: 41,
  DATA_NOUINT4: 42,
  DATA_NOUINT8: 43,
  DATA_NOUINTN: 44,
  NO_WIDETABLES: 45,
  DATA_NONLBIN: 46,
  IMAGE_NONCHAR: 47,
  BLOB_NONCHAR_16: 48,
  BLOB_NONCHAR_8: 49,
  BLOB_NONCHAR_SCSU: 50,
  DATA_NODATE: 51,
  DATA_NOTIME: 52,
  DATA_NOINTERVAL: 53,
  DATA_NOUNITEXT: 54,
  DATA_NOSINT1: 55,
  NO_LARGEIDENT: 56,
  NO_BLOB_NCHAR_16: 57,
  NO_SRVPKTSIZE: 58,
  DATA_NOXML: 59,
  NONINT_RETURN_VALUE: 60,
  /** Plain ROWFMT instead of ROWFMT2. go-dblib: `RES_NOXNLMETADATA`. */
  RES_NOXNLDATA: 61,
  RES_SUPPRESS_FMT: 62,
  RES_SUPPRESS_DONEINPROC: 63,
  /** go-dblib calls it `UNUSED_RES` (01 §12). */
  RES_FORCE_ROWFMT2: 64,
  DATA_NOBIGDATETIME: 65,
  DATA_NOUSECS: 66,
  /** No `TDS_CONTROL` tokens. */
  RES_NO_TDSCONTROL: 67,
  RPCPARAM_NOLOB: 68,
} as const;

/** Request and response bits as sets of bit numbers. */
export interface Capabilities {
  readonly request: ReadonlySet<number>;
  readonly response: ReadonlySet<number>;
}

/**
 * Mask length in bytes. 14 holds bits up to 111. CT-Lib and AdoNetCore send
 * 14 + 14, and the server echoes the layout it received (01 §5.1).
 */
export const CAPABILITY_MASK_LENGTH = 14;

const R = RequestCapability;

/**
 * The canonical request set (01 §5.4, D14), verified live on ASE 16.0 SP03:
 * mask `010860f98185ea9e6101ffffff96`. REQ_LANG_BATCH (99) is for
 * `executeMany()`, REQ_DYNAMIC_SUPPRESS_PARAMFMT (104) for prepared
 * statements. Add RPCPARAM_LOB/DATA_LOBLOCATOR
 * only together with LOB parameter and locator support.
 */
const CANONICAL_REQUEST: readonly number[] = [
  R.REQ_LANG,
  R.REQ_RPC,
  R.REQ_MSTMT,
  R.REQ_DYNF,
  R.REQ_MSG,
  R.REQ_PARAM,
  ...range(R.DATA_INT1, R.DATA_MONEYN),
  R.CON_INBAND,
  R.DATA_SENSITIVITY,
  R.DATA_BOUNDARY,
  R.DATA_FLTN,
  R.DATA_BITN,
  R.DATA_INT8,
  R.DATA_VOID,
  R.OBJECT_CHAR,
  R.OBJECT_BINARY,
  R.WIDETABLE,
  R.DATA_UINT2,
  R.DATA_UINT4,
  R.DATA_UINT8,
  R.DATA_UINTN,
  R.DATA_NLBIN,
  R.DATA_DATE,
  R.DATA_TIME,
  R.REQ_SRVPKTSIZE,
  R.DATA_UNITEXT,
  R.REQ_LARGEIDENT,
  R.REQ_BLOB_NCHAR_16,
  R.DATA_XML,
  R.REQ_CURINFO3,
  R.REQ_DBRPC2,
  R.DATA_BIGDATETIME,
  R.DATA_USECS,
  R.REQ_LANG_BATCH,
  R.REQ_DYNAMIC_SUPPRESS_PARAMFMT,
];

/**
 * The canonical response set: no TDS_DEBUG, no TDS_CONTROL (03 §0). Mask
 * `0000000000080000000200000000`. RES_NOXNLDATA stays clear, so the server
 * sends ROWFMT2 with its table and column names.
 */
const CANONICAL_RESPONSE: readonly number[] = [
  ResponseCapability.RES_NOTDSDEBUG,
  ResponseCapability.RES_NO_TDSCONTROL,
];

/** What the driver asks for at every login. */
export const CANONICAL_CAPABILITIES: Capabilities = Object.freeze({
  request: new Set(CANONICAL_REQUEST),
  response: new Set(CANONICAL_RESPONSE),
});

/**
 * Request bits never to send: expedited attentions (39), urgent events
 * (44), cluster and migration features (81, 89, 96, 97), SINT1 (82), and
 * command encryption (106). 01 §5.4. The tests check the login never
 * sends them.
 *
 * @internal
 */
export const FORBIDDEN_REQUEST_CAPABILITIES: readonly number[] = Object.freeze([
  R.CON_OOB,
  R.REQ_URGEVT,
  R.CAP_CLUSTERFAILOVER,
  R.DATA_SINT1,
  R.REQ_MIGRATE,
  R.REQ_INSTID,
  R.REQ_GRID,
  R.REQ_COMMAND_ENCRYPTION,
]);

/**
 * Response bits never to send: NOEED (2). For the tests, as above.
 *
 * @internal
 */
export const FORBIDDEN_RESPONSE_CAPABILITIES: readonly number[] = Object.freeze([
  ResponseCapability.RES_NOEED,
]);

/**
 * `bits` as a mask of `length` bytes: one big-endian bit string, so bit `k`
 * is bit `k % 8` of byte `length - 1 - floor(k / 8)` (01 §5.1). Bit 0 is
 * unused in every kind, so it is refused along with bits past the end.
 */
export function encodeCapabilityMask(
  bits: Iterable<number>,
  length: number = CAPABILITY_MASK_LENGTH,
): Buffer {
  const mask = Buffer.alloc(length);
  for (const bit of bits) {
    if (!(Number.isInteger(bit) && bit >= 1 && bit < length * 8)) {
      throw new RangeError(`capability bit ${bit} is outside 1-${length * 8 - 1}`);
    }
    const at = length - 1 - (bit >> 3);
    mask[at] = (mask[at] ?? 0) | (1 << (bit & 7));
  }
  return mask;
}

/** The bits set in `mask`, ascending. Bit 0 is reported too if a server sets it. */
export function decodeCapabilityMask(mask: Uint8Array): number[] {
  const bits: number[] = [];
  for (let bit = 0; bit < mask.length * 8; bit++) {
    if ((mask[mask.length - 1 - (bit >> 3)] ?? 0) & (1 << (bit & 7))) bits.push(bit);
  }
  return bits;
}

/**
 * The `TDS_CAPABILITY` token that follows the login record: `E2`, a u16
 * length in the session byte order, then the request mask and the response
 * mask, 14 bytes each (01 §5.1).
 */
export function encodeCapabilityToken(caps: Capabilities, byteOrder: ByteOrder = 'le'): Buffer {
  const request = encodeCapabilityMask(caps.request);
  const response = encodeCapabilityMask(caps.response);
  const length = 2 * (2 + CAPABILITY_MASK_LENGTH);
  return new ByteWriter(byteOrder, 3 + length)
    .u8(TokenCode.CAPABILITY)
    .u16(length)
    .u8(CapabilityKind.REQUEST)
    .u8(request.length)
    .bytes(request)
    .u8(CapabilityKind.RESPONSE)
    .u8(response.length)
    .bytes(response)
    .toBuffer();
}

/**
 * The server's echo as sets: what it granted of what we asked (01 §5.1).
 * A kind sent twice has its bits merged; other kinds are ignored.
 */
export function capabilitiesFromToken(token: CapabilityToken): Capabilities {
  const request = new Set<number>();
  const response = new Set<number>();
  for (const { kind, mask } of token.masks) {
    const target =
      kind === CapabilityKind.REQUEST
        ? request
        : kind === CapabilityKind.RESPONSE
          ? response
          : undefined;
    if (target === undefined) continue;
    for (const bit of decodeCapabilityMask(mask)) target.add(bit);
  }
  return { request, response };
}

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}
