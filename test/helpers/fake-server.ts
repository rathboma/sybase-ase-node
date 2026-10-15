// A scripted server for session tests, so the login, setup and logout run
// with no ASE: a Duplex to hand the session through the `socket` hook. It
// reassembles what the client sends into messages and answers each one as
// the script says, delivered in packets or byte by byte.

import { Duplex } from 'node:stream';
import { PacketType } from '../../src/protocol/packet.ts';
import { PacketReader } from '../../src/protocol/packet-reader.ts';
import { PacketWriter } from '../../src/protocol/packet-writer.ts';

export interface ClientMessage {
  /** The type of its first packet. */
  readonly type: number;
  readonly payload: Buffer;
  /** Each packet's length, header included. */
  readonly packetLengths: readonly number[];
}

export interface Reply {
  /** What to send back: whole packets, from a capture or {@link serverMessage}. */
  readonly packets?: readonly Buffer[];
  /** Then end the stream, as ASE does after a refused login or a logout. */
  readonly close?: boolean;
}

/** The answer to the client's message number `index`; `undefined` to say nothing. */
export type Script = (message: ClientMessage, index: number) => Reply | undefined;

/** How replies reach the client: a chunk per packet, or one per byte. */
export type Chunking = 'packets' | 'bytes';

export class FakeServer {
  /** The client's messages so far. */
  readonly received: ClientMessage[] = [];
  /** The client's end of the connection. */
  readonly stream: Duplex;
  /** The client half-closed its side (FIN). */
  clientEnded = false;
  private readonly script: Script;
  private readonly chunking: Chunking;
  private readonly reader = new PacketReader();
  private payloads: Buffer[] = [];
  private lengths: number[] = [];
  private firstType = 0;

  constructor(script: Script, chunking: Chunking = 'packets') {
    this.script = script;
    this.chunking = chunking;
    this.stream = new Duplex({
      read() {},
      write: (chunk: Buffer, _encoding, callback) => {
        this.receive(chunk);
        callback();
      },
      final: (callback) => {
        this.clientEnded = true;
        callback();
      },
    });
  }

  /** The `socket` hook: hands out the stream (once). */
  readonly socket = (): Promise<Duplex> => Promise.resolve(this.stream);

  /** Sends `packets` to the client now, on the next turn of the event loop. */
  send(packets: readonly Buffer[], close = false): void {
    setImmediate(() => {
      if (this.stream.destroyed) return;
      for (const packet of packets) {
        if (this.chunking === 'packets') this.stream.push(packet);
        else for (let i = 0; i < packet.length; i++) this.stream.push(packet.subarray(i, i + 1));
      }
      if (close) this.stream.push(null);
    });
  }

  private receive(chunk: Buffer): void {
    this.reader.push(chunk);
    for (let packet = this.reader.next(); packet !== undefined; packet = this.reader.next()) {
      if (this.payloads.length === 0) this.firstType = packet.type;
      this.payloads.push(packet.payload);
      this.lengths.push(packet.payload.length + 8);
      if (!packet.eom) continue;
      const message = {
        type: this.firstType,
        payload: Buffer.concat(this.payloads),
        packetLengths: this.lengths,
      };
      this.payloads = [];
      this.lengths = [];
      this.received.push(message);
      const reply = this.script(message, this.received.length - 1);
      if (reply !== undefined) this.send(reply.packets ?? [], reply.close);
    }
  }
}

/** `tokens` as one server message: RESPONSE packets of `packetSize`, EOM on the last. */
export function serverMessage(tokens: readonly Buffer[], packetSize = 512): Buffer[] {
  return new PacketWriter(packetSize).encode(PacketType.RESPONSE, Buffer.concat(tokens));
}
