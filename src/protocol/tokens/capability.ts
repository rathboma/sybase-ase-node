// TDS_CAPABILITY (0xE2): the capability masks. The server's comes after
// LOGINACK(SUCCEED) and says what it granted (docs/protocol/01 §5.1). The
// bits are named, and the masks read and written, in ../capabilities.ts.

import type { ByteReader } from '../bytes/byte-reader.ts';

/** The kinds of mask (spec p.91). */
export const CapabilityKind = {
  /** Bits set: "I want to use, or can accept, this". The server clears what it won't do. */
  REQUEST: 1,
  /** Bits set: "don't send me this". The server clears what it won't withhold. */
  RESPONSE: 2,
  /** Never sent. */
  SECURITY: 3,
} as const;

export interface CapabilityMask {
  /** One of {@link CapabilityKind}. */
  readonly kind: number;
  /**
   * The bits as sent: one big-endian bit string, so capability `k` is bit
   * `k % 8` of byte `mask.length - 1 - floor(k / 8)` (01 §5.1).
   */
  readonly mask: Buffer;
}

export interface CapabilityToken {
  readonly type: 'CAPABILITY';
  /** In the order sent, which carries no meaning. */
  readonly masks: readonly CapabilityMask[];
}

/** Entries of `u8 kind`, `u8` mask length and the mask, to the end of the token. */
export function decodeCapability(reader: ByteReader): CapabilityToken {
  const masks: CapabilityMask[] = [];
  while (reader.available() > 0) {
    const kind = reader.u8();
    masks.push({ kind, mask: reader.bytes(reader.u8()) });
  }
  return { type: 'CAPABILITY', masks };
}
