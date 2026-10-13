// A message → packets of the current send size (docs/protocol/01 §2.3, §3).

import {
  DEFAULT_PACKET_SIZE,
  HEADER_LENGTH,
  MAX_PACKET_LENGTH,
  PacketStatus,
  PacketType,
  writeHeader,
} from './packet.ts';

/**
 * Splits outgoing messages into packets. It only encodes: the transport
 * writes the packets, one message at a time, so an attention never lands
 * between the packets of another message (01 §10).
 */
export class PacketWriter {
  private size = DEFAULT_PACKET_SIZE;

  constructor(packetSize: number = DEFAULT_PACKET_SIZE) {
    this.packetSize = packetSize;
  }

  /**
   * The send size, header included: 512 until the whole login response has
   * been read, then the size the server confirmed (ENVCHANGE type 4). Never
   * more: the server drops the connection on a longer packet (01 §3).
   */
  get packetSize(): number {
    return this.size;
  }

  set packetSize(size: number) {
    const min = HEADER_LENGTH + 1;
    if (!(Number.isInteger(size) && size >= min && size <= MAX_PACKET_LENGTH)) {
      throw new RangeError(`packet size ${size} is outside ${min}-${MAX_PACKET_LENGTH}`);
    }
    this.size = size;
  }

  /**
   * The packets of one message, in order: every one full except the last,
   * which has EOM even when it is full too (go-dblib leaves EOM off then,
   * 01 §2.3). An empty payload is one header-only packet. The packets are
   * views of a single new buffer, back to back.
   */
  encode(type: number, payload: Uint8Array): Buffer[] {
    const room = this.size - HEADER_LENGTH;
    const count = Math.max(1, Math.ceil(payload.length / room));
    const out = Buffer.allocUnsafe(payload.length + count * HEADER_LENGTH);
    const packets: Buffer[] = [];
    let at = 0;
    for (let i = 0; i < count; i++) {
      const body = payload.subarray(i * room, (i + 1) * room);
      const length = HEADER_LENGTH + body.length;
      const status = i === count - 1 ? PacketStatus.EOM : 0;
      writeHeader(out, at, { type, status, length });
      out.set(body, at + HEADER_LENGTH);
      packets.push(out.subarray(at, at + length));
      at += length;
    }
    return packets;
  }

  /**
   * The attention (cancel) packet: header only, type 0x06, status ATTN|EOM
   * (01 §10). Send it between messages, never inside one.
   */
  attention(): Buffer {
    const packet = Buffer.allocUnsafe(HEADER_LENGTH);
    writeHeader(packet, 0, {
      type: PacketType.ATTN,
      status: PacketStatus.ATTN | PacketStatus.EOM,
      length: HEADER_LENGTH,
    });
    return packet;
  }
}
