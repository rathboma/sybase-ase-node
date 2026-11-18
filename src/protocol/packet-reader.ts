// Received bytes → packets (docs/protocol/01 §2, ARCHITECTURE "Framing").
// Packets come out one at a time as they complete, so the token parser can
// start on a large response before the rest arrives. Each carries the type
// of its message's first packet and whether it ends the message: messages
// are delimited only by EOM, because ASE changed the packet type in the
// middle of a message during login negotiation (01 §2.1).

import { AseError } from '../errors.ts';
import { ByteReader } from './bytes/byte-reader.ts';
import {
  HEADER_LENGTH,
  MAX_PACKET_LENGTH,
  type PacketHeader,
  PacketStatus,
  readHeader,
  UNSUPPORTED_STATUS,
} from './packet.ts';

export interface Packet {
  /** This packet's own type. */
  readonly type: number;
  /**
   * The type of the first packet of this packet's message: the one that
   * says what the message is. Later packets' types can differ (01 §2.1).
   */
  readonly firstType: number;
  readonly status: number;
  /** The last packet of its message. */
  readonly eom: boolean;
  /**
   * The 8 header bytes as received, for the debug hook. Shares memory with
   * the pushed chunk when it lies within one, so don't modify it.
   */
  readonly header: Buffer;
  /**
   * The bytes after the header. Shares memory with the pushed chunk when it
   * lies within one, so don't modify it.
   */
  readonly payload: Buffer;
}

/** A header as read: its fields and its bytes. */
interface ReceivedHeader extends PacketHeader {
  readonly bytes: Buffer;
}

/**
 * Turns received bytes into packets. Push bytes as they arrive, then call
 * `next()` until it returns `undefined`; call `end()` when the stream ends.
 *
 * A malformed header (length under 8, or over `maxPacketSize`) or an
 * encrypted body (SEAL, ENCRYPT or SYMENCRYPT status) throws an `AseError`
 * with code `EPROTOCOL` as soon as the header is in, and every later call
 * throws it again: there is no resynchronising a byte stream.
 */
export class PacketReader {
  private readonly reader = new ByteReader();
  private maxSize = MAX_PACKET_LENGTH;
  /** The current packet's header, once read, until its payload is in. */
  private header: ReceivedHeader | undefined;
  /** The current message's first type, from its first packet until the packet with EOM. */
  private messageType: number | undefined;
  /** Bytes in the packets returned so far: where the next packet starts. */
  private offset = 0;
  private failure: AseError | undefined;

  constructor(maxPacketSize: number = MAX_PACKET_LENGTH) {
    this.maxPacketSize = maxPacketSize;
  }

  /**
   * The longest packet accepted, header included. Defaults to 65535, the
   * header's limit. Lower it to the negotiated size once the login response
   * has been read; not before, as the server switches to that size within
   * the login response itself (01 §3).
   */
  get maxPacketSize(): number {
    return this.maxSize;
  }

  set maxPacketSize(size: number) {
    if (!(Number.isInteger(size) && size >= HEADER_LENGTH && size <= MAX_PACKET_LENGTH)) {
      throw new RangeError(`packet size ${size} is outside ${HEADER_LENGTH}-${MAX_PACKET_LENGTH}`);
    }
    this.maxSize = size;
  }

  /** True after a packet without EOM, until the packet that ends its message. */
  get inMessage(): boolean {
    return this.messageType !== undefined;
  }

  /** Bytes pushed that no packet returned so far holds: part of the next packet, or more. */
  get buffered(): number {
    return (this.header === undefined ? 0 : HEADER_LENGTH) + this.reader.available();
  }

  /** Appends received bytes. The reader keeps a reference: don't modify the chunk afterwards. */
  push(chunk: Buffer): void {
    this.reader.push(chunk);
  }

  /** The next complete packet, or `undefined` until more bytes arrive. */
  next(): Packet | undefined {
    if (this.failure !== undefined) throw this.failure;
    const reader = this.reader;
    let header = this.header;
    if (header === undefined) {
      if (reader.available() < HEADER_LENGTH) return undefined;
      header = this.readHeader();
      this.header = header;
    }
    const size = header.length - HEADER_LENGTH;
    if (reader.available() < size) return undefined;
    const payload = reader.view(size);
    reader.compact();
    this.header = undefined;
    this.offset += header.length;

    const firstType = this.messageType ?? header.type;
    const eom = (header.status & PacketStatus.EOM) !== 0;
    this.messageType = eom ? undefined : firstType;
    return {
      type: header.type,
      firstType,
      status: header.status,
      eom,
      header: header.bytes,
      payload,
    };
  }

  /**
   * Says the byte stream has ended. Call it once `next()` has returned
   * `undefined`. Throws `EPROTOCOL` if the stream stopped part-way through a
   * packet or a message.
   */
  end(): void {
    if (this.failure !== undefined) throw this.failure;
    const buffered = this.reader.available();
    const at = `stream ended at byte ${this.offset}`;
    if (this.header !== undefined) {
      this.fail(
        `${at}, ${HEADER_LENGTH + buffered} bytes into a ${this.header.length}-byte packet`,
      );
    }
    if (buffered > 0) this.fail(`${at}, ${buffered} bytes into a packet header`);
    if (this.messageType !== undefined) {
      this.fail(`${at}, inside a message: its last packet had no EOM`);
    }
  }

  private readHeader(): ReceivedHeader {
    const bytes = this.reader.view(HEADER_LENGTH);
    // Then channel, packet number and window: always 0 from ASE, and
    // meaningless without multiplexing, which we don't do.
    const { type, status, length } = readHeader(bytes);
    const bad = `bad packet at byte ${this.offset} (type 0x${hex(type)})`;
    if (length < HEADER_LENGTH) {
      this.fail(`${bad}: length ${length} is shorter than the ${HEADER_LENGTH}-byte header`);
    }
    if (length > this.maxSize) {
      this.fail(`${bad}: length ${length} is over the ${this.maxSize}-byte packet size`);
    }
    if ((status & UNSUPPORTED_STATUS) !== 0) {
      this.fail(
        `${bad}: status 0x${hex(status)} marks an encrypted body (SEAL, ENCRYPT or SYMENCRYPT), which is not supported`,
      );
    }
    return { type, status, length, bytes };
  }

  private fail(message: string): never {
    this.failure = new AseError('EPROTOCOL', message);
    throw this.failure;
  }
}

function hex(byte: number): string {
  return byte.toString(16).padStart(2, '0');
}
