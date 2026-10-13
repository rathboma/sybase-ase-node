// The 8-byte TDS packet header and its constants (docs/protocol/01 §2).

/** Packet (buffer) types the driver sends or may receive (01 §2.1). */
export const PacketType = {
  /** Login record + CAPABILITY. */
  LOGIN: 0x02,
  /** The server's usual response type. */
  RESPONSE: 0x04,
  /** Attention (cancel): a header-only packet. */
  ATTN: 0x06,
  /** Every tokenized request, and sometimes a response or part of one. */
  NORMAL: 0x0f,
} as const;

/** Header status bits (01 §2.2). */
export const PacketStatus = {
  /** Last packet of a message. */
  EOM: 0x01,
  /** Acknowledges an attention. ASE 16 never sets it (01 §10). */
  ATTNACK: 0x02,
  /** Attention request. */
  ATTN: 0x04,
  /** Event notification. */
  EVENT: 0x08,
  /** "Sealed" (encrypted) body, from the old security services. Unsupported. */
  SEAL: 0x10,
  /** Encrypted body, SQL Anywhere only. Unsupported. */
  ENCRYPT: 0x20,
  /** Body encrypted with the on-demand command encryption key. Unsupported. */
  SYMENCRYPT: 0x40,
} as const;

/** Status bits that mean an encrypted body we can't read. */
export const UNSUPPORTED_STATUS: number =
  PacketStatus.SEAL | PacketStatus.ENCRYPT | PacketStatus.SYMENCRYPT;

export const HEADER_LENGTH = 8;

/** The send size until the login response is read; the login is always sent in 512-byte packets (01 §3). */
export const DEFAULT_PACKET_SIZE = 512;

/** The largest length the header's u16 can hold. */
export const MAX_PACKET_LENGTH = 0xffff;

export interface PacketHeader {
  readonly type: number;
  readonly status: number;
  /** The whole packet's length, header included. */
  readonly length: number;
}

/**
 * Writes a header into `target` at `offset`. The length is big-endian
 * whatever the session byte order; channel, packet number and window are
 * always 0 (we don't multiplex).
 */
export function writeHeader(target: Uint8Array, offset: number, header: PacketHeader): void {
  const { type, status, length } = header;
  checkByte('type', type);
  checkByte('status', status);
  if (!(Number.isInteger(length) && length >= HEADER_LENGTH && length <= MAX_PACKET_LENGTH)) {
    throw new RangeError(
      `packet length ${length} is outside ${HEADER_LENGTH}-${MAX_PACKET_LENGTH}`,
    );
  }
  if (!(Number.isInteger(offset) && offset >= 0 && offset + HEADER_LENGTH <= target.length)) {
    throw new RangeError(`no room for a header at offset ${offset} of ${target.length} bytes`);
  }
  target[offset] = type;
  target[offset + 1] = status;
  target[offset + 2] = length >> 8;
  target[offset + 3] = length & 0xff;
  target.fill(0, offset + 4, offset + HEADER_LENGTH);
}

/** Reads the header at `offset`. Checks nothing beyond there being 8 bytes. */
export function readHeader(source: Uint8Array, offset = 0): PacketHeader {
  if (!(Number.isInteger(offset) && offset >= 0 && offset + HEADER_LENGTH <= source.length)) {
    throw new RangeError(`no header at offset ${offset} of ${source.length} bytes`);
  }
  return {
    type: source[offset] as number,
    status: source[offset + 1] as number,
    length: ((source[offset + 2] as number) << 8) | (source[offset + 3] as number),
  };
}

function checkByte(name: string, value: number): void {
  if (!(Number.isInteger(value) && value >= 0 && value <= 0xff)) {
    throw new RangeError(`packet ${name} ${value} is not a byte`);
  }
}
