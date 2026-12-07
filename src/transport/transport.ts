// Packets over a byte stream (ARCHITECTURE "Transport"): writes each
// outgoing message as packets of the current size, turns incoming bytes
// into packets, and reports the end of the stream once, with the reason.
// Reading can pause between packets, for a consumer that can't keep up
// with a streamed result (backpressure, M6.1).

import type { Duplex } from 'node:stream';
import { type DebugHook, emitDebug } from '../diagnostics.ts';
import { AseError, isAseError } from '../errors.ts';
import type { Packet } from '../protocol/packet-reader.ts';
import { PacketReader } from '../protocol/packet-reader.ts';
import { PacketWriter } from '../protocol/packet-writer.ts';
import { errorMessage } from '../util.ts';

export interface TransportHandler {
  /**
   * A packet arrived. Throwing ends the transport with that error (an
   * `AseError` as thrown, anything else as `EPROTOCOL`), reported to
   * `closed`.
   */
  packet(packet: Packet): void;
  /**
   * The stream ended by itself: `error` says why when it failed (`ESOCKET`;
   * `ECLOSED` when the server closed it part-way through a packet or a
   * message, as ASE does to a session killed while it sends; `EPROTOCOL`
   * for bytes that aren't TDS, and for an end before one whole packet
   * came; `ETLS` when those bytes were a TLS alert, from an SSL port), and
   * is `undefined` when the server simply closed it between
   * messages. Called at most once, and never after `destroy()`.
   */
  closed(error: AseError | undefined): void;
}

/** How the stream's end was seen, held while packets before it are still to be handed over. */
type StreamEnd = 'end' | 'close';

export class Transport {
  private readonly stream: Duplex;
  private readonly handler: TransportHandler;
  private readonly reader = new PacketReader();
  private readonly writer = new PacketWriter();
  private readonly debug: DebugHook | undefined;
  private done = false;
  private isPaused = false;
  /** Inside {@link pump}: a `resume()` from a packet handler leaves the handing over to it. */
  private pumping = false;
  /** The stream ended while packets received before the end were held by a pause. */
  private ended: StreamEnd | undefined;
  /** A whole packet has come: the peer speaks TDS, so an end part-way is a disconnect. */
  private spoken = false;
  /** The first two bytes received, to tell a TLS alert from TDS. */
  private readonly head: number[] = [];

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
   * Reading is paused: see {@link pause}. For the tests: the session
   * keeps its own account.
   *
   * @internal
   */
  get paused(): boolean {
    return this.isPaused;
  }

  /** Bytes received that haven't been handed over as packets yet. */
  get buffered(): number {
    return this.reader.buffered;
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
    const packets = this.writer.encode(type, payload);
    stream.cork();
    for (const packet of packets) stream.write(packet);
    stream.uncork();
    // Once the message is written whole: a hook that cancels the request
    // on hearing one of its packets must not put the attention between two.
    if (debug !== undefined) {
      for (const packet of packets) emitDebug(debug, { kind: 'packet', dir: 'c2s', bytes: packet });
    }
  }

  /**
   * Writes the attention packet, which cancels the request in flight
   * (01 §10). In band, after the request it cancels: `send()` writes a
   * message whole, so an attention never lands between two of its packets.
   * Throws `ECLOSED` once closed.
   */
  attention(): void {
    if (this.done) throw new AseError('ECLOSED', 'the connection is closed');
    const packet = this.writer.attention();
    this.stream.write(packet);
    if (this.debug !== undefined)
      emitDebug(this.debug, { kind: 'packet', dir: 'c2s', bytes: packet });
  }

  /**
   * Stops handing packets to the handler, once the one it is handling (if
   * any) is done, and stops reading the stream, so the server's sends
   * back up into TCP's window. Packets already received wait, and so does
   * the news of the stream's end; a socket error doesn't (it is reported
   * at once). Idempotent.
   */
  pause(): void {
    if (this.done || this.isPaused) return;
    this.isPaused = true;
    this.stream.pause();
  }

  /**
   * Hands over the packets that waited, then reads the stream again,
   * unless the handler pauses once more meanwhile. Idempotent.
   */
  resume(): void {
    if (this.done || !this.isPaused) return;
    this.isPaused = false;
    this.pump();
    if (!this.isPaused && !this.done) this.stream.resume();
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

  /**
   * Hands the complete packets received to the handler, one by one, until
   * none is left or it pauses; then, if the stream has ended, reports it.
   */
  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      const { debug, reader } = this;
      while (!this.isPaused && !this.done) {
        const packet = reader.next();
        if (packet === undefined) break;
        this.spoken = true;
        if (debug !== undefined) {
          const bytes = Buffer.concat([packet.header, packet.payload]);
          emitDebug(debug, { kind: 'packet', dir: 's2c', bytes });
        }
        this.handler.packet(packet);
      }
    } catch (error) {
      this.finish(
        isAseError(error)
          ? error
          : new AseError('EPROTOCOL', `the response couldn't be handled: ${errorMessage(error)}`, {
              cause: error,
            }),
      );
    } finally {
      this.pumping = false;
    }
    if (this.ended !== undefined && !this.isPaused) this.endOfStream(this.ended);
  }

  private endOfStream(how: StreamEnd): void {
    if (this.done) return;
    if (how === 'close') {
      this.finish(undefined);
      return;
    }
    let error: AseError | undefined;
    try {
      this.reader.end();
    } catch (thrown) {
      // A server that stops in the middle of a packet or a message: a
      // disconnect (ASE closes a killed session's connection wherever it
      // is, 01 §9), not bytes that aren't TDS, which mostly fail as they
      // arrive. Unless not one whole packet came: a peer that sends a few
      // bytes and closes (a TLS port's alert) isn't speaking TDS.
      error = this.tlsPortError(thrown as AseError) ?? (thrown as AseError);
      if (this.spoken) {
        error = new AseError(
          'ECLOSED',
          `the server closed the connection part-way through a message (${error.message})`,
          { cause: error },
        );
      }
    }
    this.finish(error);
  }

  private readonly onData = (chunk: Buffer): void => {
    if (this.done) return;
    for (let i = 0; this.head.length < 2 && i < chunk.length; i++) this.head.push(chunk[i] ?? 0);
    this.reader.push(chunk);
    this.pump();
  };

  /** `end`, then `close`; or `close` alone when the stream was destroyed. The first seen counts. */
  private seeEnd(how: StreamEnd): void {
    if (this.done || this.ended !== undefined) return;
    this.ended = how;
    if (!this.isPaused) this.endOfStream(how);
  }

  private readonly onEnd = (): void => this.seeEnd('end');

  private readonly onClose = (): void => this.seeEnd('close');

  private readonly onError = (error: Error): void => {
    // An AseError is the stream's own verdict (a TLS failure after the
    // handshake is ETLS): as it is.
    this.finish(
      isAseError(error)
        ? error
        : (this.tlsPortError(error) ??
            new AseError(
              'ESOCKET',
              `the connection failed: ${error.message}${this.resetHint(error)}`,
              {
                cause: error,
              },
            )),
    );
  };

  /**
   * For a reset before the server sent a byte: a TLS port resets a
   * plaintext login, and Windows drops the alert that came first when the
   * reset arrives (01 §8.2), so this may be one. Empty otherwise.
   */
  private resetHint(error: Error & { code?: string }): string {
    if (this.spoken || this.head.length > 0 || error.code !== 'ECONNRESET') return '';
    return '. A TLS port resets a plaintext login: if this is one, connect with the tls option';
  }

  /**
   * `ETLS` if what came before any packet was a TLS alert (`15 03`, never
   * the start of a TDS packet): a TDS login sent to an SSL port gets one,
   * then the connection closes, or is reset as the login went unread (01
   * §8.2). `undefined` otherwise.
   */
  private tlsPortError(cause: Error): AseError | undefined {
    if (this.spoken || this.head[0] !== 0x15 || this.head[1] !== 0x03) return undefined;
    return new AseError(
      'ETLS',
      'the server answered with a TLS alert: the port speaks TLS, so connect with the tls option',
      { cause },
    );
  }
}
