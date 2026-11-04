// Packets over a byte stream (ARCHITECTURE "Transport"): writes each
// outgoing message as packets of the current size, turns incoming bytes
// into packets, and reports the end of the stream once, with the reason.

import type { Duplex } from 'node:stream';
import { type DebugHook, emitDebug } from '../diagnostics.ts';
import { AseError, isAseError } from '../errors.ts';
import type { Packet } from '../protocol/packet-reader.ts';
import { PacketReader } from '../protocol/packet-reader.ts';
import { PacketWriter } from '../protocol/packet-writer.ts';

export interface TransportHandler {
  /**
   * A packet arrived. Throwing ends the transport with that error (an
   * `AseError` as thrown, anything else as `EPROTOCOL`), reported to
   * `closed`.
   */
  packet(packet: Packet): void;
  /**
   * The stream ended by itself: `error` says why when it failed (`ESOCKET`,
   * or `EPROTOCOL` for bytes that aren't TDS), and is `undefined` when the
   * server simply closed it. Called at most once, and never after `destroy()`.
   */
  closed(error: AseError | undefined): void;
}

export class Transport {
  private readonly stream: Duplex;
  private readonly handler: TransportHandler;
  private readonly reader = new PacketReader();
  private readonly writer = new PacketWriter();
  private readonly debug: DebugHook | undefined;
  private done = false;

  /** `debug` hears every packet sent and received, before the handler sees a received one. */
  constructor(stream: Duplex, handler: TransportHandler, debug?: DebugHook) {
    this.stream = stream;
    this.handler = handler;
    this.debug = debug;
    stream.on('data', this.onData);
    stream.on('end', this.onEnd);
    stream.on('close', this.onClose);
    // Stays attached for good: an 'error' with no listener would crash the process.
    stream.on('error', this.onError);
  }

  /** The stream has ended or been destroyed. */
  get closed(): boolean {
    return this.done;
  }

  /**
   * The send size, and the longest packet accepted. 512 and 65535 during
   * login; set both to the negotiated size once the login response is in
   * (01 §3).
   */
  set packetSize(size: number) {
    this.writer.packetSize = size;
    this.reader.maxPacketSize = size;
  }

  /** Writes one message as packets of type `type`, in a single write. Throws `ECLOSED` once closed. */
  send(type: number, payload: Uint8Array): void {
    if (this.done) throw new AseError('ECLOSED', 'the connection is closed');
    const { stream, debug } = this;
    stream.cork();
    for (const packet of this.writer.encode(type, payload)) {
      stream.write(packet);
      if (debug !== undefined) emitDebug(debug, { kind: 'packet', dir: 'c2s', bytes: packet });
    }
    stream.uncork();
  }

  /** Half-closes the stream: the server sees the end of our side and closes its own. */
  end(): void {
    if (!this.done) this.stream.end();
  }

  /** Closes the stream now. `closed` isn't called. */
  destroy(): void {
    if (this.done) return;
    this.done = true;
    this.stream.destroy();
  }

  private finish(error: AseError | undefined): void {
    if (this.done) return;
    this.done = true;
    this.stream.destroy();
    this.handler.closed(error);
  }

  private readonly onData = (chunk: Buffer): void => {
    if (this.done) return;
    try {
      this.reader.push(chunk);
      const debug = this.debug;
      for (let packet = this.reader.next(); packet !== undefined; packet = this.reader.next()) {
        if (debug !== undefined) {
          const bytes = Buffer.concat([packet.header, packet.payload]);
          emitDebug(debug, { kind: 'packet', dir: 's2c', bytes });
        }
        this.handler.packet(packet);
        if (this.done) return;
      }
    } catch (error) {
      this.finish(
        isAseError(error)
          ? error
          : new AseError('EPROTOCOL', `the response couldn't be handled: ${describe(error)}`, {
              cause: error,
            }),
      );
    }
  };

  private readonly onEnd = (): void => {
    if (this.done) return;
    let error: AseError | undefined;
    try {
      // A server that stops in the middle of a packet or a message.
      this.reader.end();
    } catch (thrown) {
      error = thrown as AseError;
    }
    this.finish(error);
  };

  private readonly onClose = (): void => this.finish(undefined);

  private readonly onError = (error: Error): void => {
    this.finish(
      new AseError('ESOCKET', `the connection failed: ${error.message}`, { cause: error }),
    );
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
