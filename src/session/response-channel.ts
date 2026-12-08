// The request/response channel of a session (Rule 2, 03 §5.6, §8): one
// message out, its response read token by token up to its end, then the
// next. Owns the response in flight: where its tokens go, the final DONE
// that must end it, the transaction flag that DONE carries, and a cancel's
// attention, probes and acknowledgement (src/session/cancel.ts). While the
// session opens it also reads the message a failed login script may send
// unasked (01 §6.4): that is the opening policy, which the session drops
// once it is open. The session keeps the rest of its state (the ENVCHANGEs
// it applies, its state machine) and is told through a ChannelHost; the
// transport is anything with the few methods below, so the channel can be
// tested without a socket.

import { type DebugHook, emitDebug } from '../diagnostics.ts';
import { AseError, type ServerMessage } from '../errors.ts';
import type { ByteOrder } from '../protocol/bytes/byte-reader.ts';
import { PacketStatus, PacketType } from '../protocol/packet.ts';
import type { Packet } from '../protocol/packet-reader.ts';
import type { Token } from '../protocol/tokens/decoders.ts';
import { type DoneToken, hasMore, inTransaction, isAttentionAck } from '../protocol/tokens/done.ts';
import type { EnvChangeToken } from '../protocol/tokens/envchange.ts';
import type { TokenStreamParser } from '../protocol/tokens/token-stream-parser.ts';
import { DEFAULT_TYPE_MAPPING, type TypeMapping } from '../types/type-options.ts';
import { noop, plural } from '../util.ts';
import { Cancel, messageTail, probeSql } from './cancel.ts';
import { loginScriptFailure } from './login.ts';
import { isDone, serverMessage } from './messages.ts';

/** What the channel needs of the transport. */
export interface ChannelTransport {
  /** The stream has ended or been destroyed. */
  readonly closed: boolean;
  /** Bytes received that haven't been handed over as packets yet. */
  readonly buffered: number;
  send(type: number, payload: Uint8Array): void;
  attention(): void;
  resume(): void;
}

/** What the channel tells the session, and asks of it. */
export interface ChannelHost {
  /** The session has closed: nothing more may be sent. */
  isClosed(): boolean;
  /** What a request fails with once the session has closed. */
  closedError(): AseError;
  /** Closes the session now, with `error`. */
  destroy(error: AseError): void;
  /** An ENVCHANGE, as it is read: in a response being dropped too. */
  envChange(token: EnvChangeToken): void;
  /** A cancel has sent its attention. */
  cancelStarted(): void;
  /** A response has been read to its end, after a cancel too: the channel is free. */
  responseEnded(): void;
  /** A cancel is over: the connection is back in step, the cancelled request about to fail. */
  cancelEnded(): void;
  /** A probe's message ({@link probeSql}), in the session's charset. */
  language(sql: string): Uint8Array;
}

/**
 * The checks that hold only while the session opens (01 §6.4): a failed
 * login script's message may come with no request in flight, and is read
 * to fail the session with it.
 */
export interface OpeningPolicy {
  /** The messages of the login so far: a failed script's error carries them. */
  startup(): readonly ServerMessage[];
  /** A failed login script's message has come: these are its messages. */
  scriptFailed(messages: ServerMessage[]): void;
}

export interface ChannelOptions {
  readonly byteOrder: ByteOrder;
  /** How long a cancel may take before the connection is closed; 0 for ever. */
  readonly cancelTimeoutMs: number;
  readonly debug?: DebugHook | undefined;
}

/** The request in flight: where its tokens go, and how it ends. */
interface PendingResponse {
  readonly onToken: (token: Token) => void;
  /** The last token so far, which must end the response (03 §5.6). */
  last: Token | undefined;
  /** The last bytes of the message being read, as many as a DONE token has: where a cancel's acknowledgement is. */
  tail: Buffer;
  readonly resolve: () => void;
  readonly reject: (error: AseError) => void;
  /** The request it belongs to, if any: only it can be cancelled. */
  readonly owner: object | undefined;
  /** A transaction was open when the request was sent. */
  readonly inTransaction: boolean;
  /** The cancel under way, once an attention has been sent for it. */
  attention: Cancel | undefined;
  /**
   * The opening policy, when it was read while the session opened: then
   * {@link messages} are kept, as it may be a failed login script's (01
   * §6.4) if it ends without a final DONE, even once the session is open.
   */
  readonly opening: OpeningPolicy | undefined;
  /** With {@link opening}: the messages of the message being read. */
  messages: ServerMessage[] | undefined;
  /**
   * No request asked for it: a message the server sent while the session
   * opened and no request was in flight. Only a failed login script's may
   * come so (01 §6.4); it fails the session at its end either way.
   */
  readonly unasked: boolean;
}

const NO_BYTES: Buffer = Buffer.alloc(0);

export class ResponseChannel {
  private readonly transport: ChannelTransport;
  private readonly parser: TokenStreamParser<Token>;
  private readonly host: ChannelHost;
  private readonly options: ChannelOptions;
  private pending: PendingResponse | undefined;
  /** Set while the session opens: see {@link OpeningPolicy}. */
  private opening: OpeningPolicy | undefined;
  private transactionOpen = false;
  /** The probes sent after cancels so far: the next one's number is one more. */
  private syncProbes = 0;

  constructor(
    transport: ChannelTransport,
    parser: TokenStreamParser<Token>,
    host: ChannelHost,
    options: ChannelOptions,
    opening?: OpeningPolicy,
  ) {
    this.transport = transport;
    this.parser = parser;
    this.host = host;
    this.options = options;
    this.opening = opening;
  }

  /** The session is still opening: the {@link OpeningPolicy} holds. */
  get isOpening(): boolean {
    return this.opening !== undefined;
  }

  /** The session is open: drops the {@link OpeningPolicy}. */
  opened(): void {
    this.opening = undefined;
  }

  /** A transaction is open, as the last response's final DONE said (03 §8.3). */
  get inTransaction(): boolean {
    return this.transactionOpen;
  }

  /** `owner`'s request is the one in flight: its response is being read. */
  inFlight(owner: object): boolean {
    return this.pending !== undefined && this.pending.owner === owner;
  }

  /**
   * Sends one message and hands each token of the response to `onToken`
   * as it arrives, its values decoded as `types` says (D33): every message
   * sets its own, the driver's own requests the defaults, so none decodes
   * by what a request before it asked for. Resolves once the response has
   * been read, up to EOM. `owner` is the request it belongs to, which
   * {@link cancel} names.
   */
  send(
    type: number,
    payload: Uint8Array,
    onToken: (token: Token) => void,
    types: TypeMapping = DEFAULT_TYPE_MAPPING,
    owner?: object,
  ): Promise<void> {
    if (this.host.isClosed()) return Promise.reject(this.host.closedError());
    const stray = this.transport.buffered;
    const unasked = this.pending?.unasked === true ? this.pending : undefined;
    if (this.opening !== undefined && (stray > 0 || unasked !== undefined)) {
      // The rest of a message the server sent unasked while the session
      // opens, maybe a failed login script's (01 §6.4): it is read first,
      // and fails the session at its end either way. This request waits
      // for it, unsent, and fails with it.
      return new Promise((_, reject) => {
        this.pending = { ...(unasked ?? this.unaskedResponse()), reject };
      });
    }
    if (stray > 0) {
      // Bytes that came while no request was in flight, short of a packet
      // (a whole one fails as it arrives): read as the start of this
      // request's answer, they would leave it waiting for good.
      const what = `the server sent ${plural(stray, 'byte')} with no request in flight`;
      this.host.destroy(new AseError('EPROTOCOL', what));
      return Promise.reject(this.host.closedError());
    }
    return new Promise((resolve, reject) => {
      this.pending = {
        onToken,
        last: undefined,
        tail: NO_BYTES,
        resolve,
        reject,
        owner,
        inTransaction: this.transactionOpen,
        attention: undefined,
        opening: this.opening,
        messages: this.opening !== undefined ? [] : undefined,
        unasked: false,
      };
      // The previous response has been read to EOM: nothing is left to
      // decode by its mapping (Rule 2).
      this.parser.context.types = types;
      this.transport.send(type, payload);
    });
  }

  /**
   * Cancels `owner`'s request on the wire, if its response is still being
   * read and no cancel is under way (03 §8.2): sends the attention, after
   * which {@link onPacket} drops the response up to the server's
   * acknowledgement and puts the connection back in step; the request then
   * rejects with `reason`. If the cancel isn't over within
   * `cancelTimeoutMs`, the session is destroyed with `ECANCEL_TIMEOUT`.
   */
  cancel(owner: object, reason: AseError): void {
    const pending = this.pending;
    if (pending === undefined || pending.owner !== owner || pending.attention !== undefined) return;
    if (this.transport.closed) return;
    pending.attention = new Cancel(reason, {
      byteOrder: this.options.byteOrder,
      timeoutMs: this.options.cancelTimeoutMs,
      onTimeout: (error) => this.host.destroy(error),
      probe: () => this.probe(),
    });
    this.host.cancelStarted();
    this.transport.attention();
    // The acknowledgement comes after whatever the reader left unread.
    this.transport.resume();
  }

  /**
   * The session has closed: nothing is in flight any more, and a cancel
   * under way stops. Returns how to fail the request that was, if any.
   */
  abandon(): ((error: AseError) => void) | undefined {
    const pending = this.pending;
    this.pending = undefined;
    pending?.attention?.stop();
    return pending?.reject;
  }

  /** A packet from the server. What it throws closes the session. */
  onPacket(packet: Packet): void {
    // While the session opens, a failed login script's message may come
    // with no request in flight (01 §6.4): read it, to fail with it.
    if (this.pending === undefined && this.opening !== undefined) {
      this.pending = this.unaskedResponse();
    }
    const pending = this.pending;
    if (pending === undefined) {
      const type = packet.type.toString(16).padStart(2, '0');
      throw new AseError(
        'EPROTOCOL',
        `the server sent a packet (type 0x${type}) with no request in flight`,
      );
    }
    const { parser } = this;
    pending.tail = messageTail(pending.tail, packet.payload);
    if (pending.attention !== undefined && (packet.status & PacketStatus.ATTNACK) !== 0) {
      pending.attention.packetAcked();
    }
    if (pending.attention === undefined || pending.attention.parsing) {
      try {
        parser.push(packet.payload);
        this.readTokens(pending);
        if (packet.eom) parser.endMessage();
      } catch (error) {
        // A response being dropped may not parse to its end (03 §8.1).
        if (pending.attention?.unparsable(error) !== true) throw error;
      }
    }
    if (packet.eom) this.messageEnd(pending);
  }

  /** The end of a message of `pending`'s response. */
  private messageEnd(pending: PendingResponse): void {
    const attention = pending.attention;
    const step = attention?.messageEnd(pending.tail);
    if (step?.last !== undefined) pending.last = step.last;
    if (step?.resetParser === true) this.parser.reset();
    pending.tail = NO_BYTES;
    const last = pending.last;
    if (step !== undefined) {
      if (!step.over) return;
    } else if (pending.unasked || !(last !== undefined && isFinalDone(last))) {
      throw this.unfinished(pending, last);
    }
    // Nothing may follow a response until the next request is sent (Rule
    // 2): bytes already here would be read as the start of its answer.
    // While the session opens, a failed login script's message may: it is
    // read next, as a message no request asked for (01 §6.4).
    const extra = this.transport.buffered;
    if (extra > 0 && this.opening === undefined) {
      throw new AseError(
        'EPROTOCOL',
        `the server sent ${plural(extra, 'byte')} after the response, with no request in flight`,
      );
    }
    this.pending = undefined;
    // After a cancel too: the acknowledgement and the probes' answers carry it (03 §8.3).
    if (last !== undefined && isDone(last)) this.transactionOpen = inTransaction(last);
    this.host.responseEnded();
    // A streamed request may have paused reading in its last packet: what
    // comes next is the next request's.
    this.transport.resume();
    if (attention === undefined) {
      pending.resolve();
      return;
    }
    attention.stop();
    this.host.cancelEnded();
    pending.reject(attention.failure(pending.inTransaction, this.transactionOpen));
  }

  /**
   * What a message that ended without a final DONE, or that no request
   * asked for, closes the session with.
   */
  private unfinished(pending: PendingResponse, last: Token | undefined): AseError {
    // A failed login script's message: a lone EED 1638, no DONE (01 §6.4).
    // Read while the session opened, it counts as such: the session may
    // have opened since its first packet.
    const final = last !== undefined && isFinalDone(last);
    const { opening } = pending;
    if (opening !== undefined && !final) {
      const messages = pending.messages ?? [];
      const failure = loginScriptFailure(messages, opening.startup());
      if (failure !== undefined) {
        opening.scriptFailed(messages);
        return failure;
      }
    }
    if (pending.unasked) {
      return new AseError('EPROTOCOL', 'the server sent a message with no request in flight');
    }
    // A response ends with a DONE or DONEPROC without MORE (03 §5.6).
    const what = last === undefined ? 'no token' : last.type;
    return new AseError('EPROTOCOL', `the response ended with ${what}, not a final DONE`);
  }

  /** Takes the tokens that are complete so far: to the request, or dropped once it is being cancelled. */
  private readTokens(pending: PendingResponse): void {
    const { parser } = this;
    const { debug } = this.options;
    for (let token = parser.next(); token !== undefined; token = parser.next()) {
      if (debug !== undefined) emitDebug(debug, { kind: 'token', token });
      // Also in a response being dropped: what the request did stays done.
      if (token.type === 'ENVCHANGE') this.host.envChange(token);
      pending.last = token;
      if (pending.messages !== undefined) {
        const message = serverMessage(token);
        if (message !== undefined) pending.messages.push(message);
      }
      // Read anew for each token: the debug hook may have cancelled the request.
      const attention = pending.attention;
      if (attention === undefined) {
        if (isDone(token) && isAttentionAck(token)) {
          // Reading it as the response would put every later request one answer out of step.
          throw new AseError(
            'EPROTOCOL',
            'the server acknowledged a cancel (a DONE with ATTN) that no request had sent',
          );
        }
        pending.onToken(token);
      } else {
        attention.token(token);
      }
    }
  }

  /** What reads a message no request asked for while the session opens (01 §6.4). */
  private unaskedResponse(): PendingResponse {
    return {
      onToken: noop,
      last: undefined,
      tail: NO_BYTES,
      resolve: noop,
      reject: noop,
      owner: undefined,
      inTransaction: this.transactionOpen,
      attention: undefined,
      opening: this.opening,
      messages: [],
      unasked: true,
    };
  }

  /** Sends the next probe of a cancel (03 §8.4), numbered as no probe of this session before it. */
  private probe(): number {
    this.syncProbes += 1;
    const payload = this.host.language(probeSql(this.syncProbes));
    this.transport.send(PacketType.NORMAL, payload);
    return this.syncProbes;
  }
}

/** What ends a response: a DONE or DONEPROC without MORE (03 §5.6). */
export function isFinalDone(token: Token): token is DoneToken {
  return (token.type === 'DONE' || token.type === 'DONEPROC') && !hasMore(token);
}
