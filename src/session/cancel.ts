// A cancel on the wire (03 §8): after the attention, the response is read
// and dropped up to the server's acknowledgement; then probes go out until
// one is answered, which puts the connection back in step whatever the
// server made of the attention (03 §8.4). The session feeds this the
// tokens and the ends of messages; this says when the cancel is over.

import { AseError } from '../errors.ts';
import type { ByteOrder } from '../protocol/bytes/byte-reader.ts';
import type { Token } from '../protocol/tokens/decoders.ts';
import { DoneStatus, type DoneToken, isAttentionAck, TranState } from '../protocol/tokens/done.ts';
import { TokenCode } from '../protocol/tokens/index.ts';
import { isDone, serverMessage } from './messages.ts';

/**
 * The most probes one cancel sends before the connection is given up:
 * the servers needed three at most (03 §8.4).
 */
const MAX_SYNC_PROBES = 6;

/**
 * A probe is `select @sybase_ase_node_sync_<n>`: a variable never
 * declared, so the server answers with error 137 naming it and runs
 * nothing. It does so whatever the session's state (`set noexec on`,
 * chained mode, a transaction, which stays as it was), which no
 * statement that has to run can promise (LIVE, 03 §8.4).
 */
const SYNC_VARIABLE = '@sybase_ase_node_sync_';
const UNDECLARED_VARIABLE = 137;
const SYNC_ANSWER = new RegExp(`${SYNC_VARIABLE}(\\d+)`);

/** The SQL of probe number `n`. */
export function probeSql(n: number): string {
  return `select ${SYNC_VARIABLE}${n}`;
}

export interface CancelOptions {
  readonly byteOrder: ByteOrder;
  /** How long the whole cancel may take; 0 for ever. */
  readonly timeoutMs: number;
  /** The cancel took too long: the connection must be closed with `error`. */
  readonly onTimeout: (error: AseError) => void;
  /** Sends a probe, numbered as no probe of the session before it, and returns its number. */
  readonly probe: () => number;
}

/** What the end of a message meant to a cancel. */
export interface CancelStep {
  /** The cancel is over: the connection is back in step with the server. */
  readonly over: boolean;
  /**
   * The acknowledgement that ended a message that couldn't be parsed: the
   * message's last token, for the transaction state.
   */
  readonly last: DoneToken | undefined;
  /** The message couldn't be parsed: the parser must start afresh. */
  readonly resetParser: boolean;
}

export class Cancel {
  /** What the request fails with once the cancel is over. */
  readonly reason: AseError;
  private readonly options: CancelOptions;
  /** Closes the connection if the cancel takes too long. */
  private readonly timer: NodeJS.Timeout | undefined;
  /** The acknowledgement is in: a DONE with ATTN, or a packet with ATTNACK. */
  private acked = false;
  /** The DONE that acknowledged, which says what became of the transaction (03 §8.3). */
  private ack: DoneToken | undefined;
  /**
   * Why the message being read can't be parsed, once it can't: the rest
   * of it is only looked at for the acknowledgement at its end (03 §8.1).
   */
  private unreadable: unknown;
  /** The probes sent since, by their numbers: each one's answer names it. */
  private readonly probes: number[] = [];
  /** The probe the message being read answers, if it answers one. */
  private answer: number | undefined;
  /** Once a probe has been answered: the answers still due to the probes sent after it. */
  private remaining: number | undefined;

  /** The attention has just been sent. */
  constructor(reason: AseError, options: CancelOptions) {
    this.reason = reason;
    this.options = options;
    const { timeoutMs, onTimeout } = options;
    this.timer =
      timeoutMs > 0
        ? setTimeout(() => {
            const late = `the server did not acknowledge the cancel within ${timeoutMs} ms, so the connection was closed`;
            onTimeout(new AseError('ECANCEL_TIMEOUT', late, { cause: reason }));
          }, timeoutMs)
        : undefined;
  }

  /** The message being read can still be parsed: its tokens should be. */
  get parsing(): boolean {
    return this.unreadable === undefined;
  }

  /** A packet with ATTNACK: the spec's acknowledgement, which ASE never sends (01 §10). */
  packetAcked(): void {
    this.acked = true;
  }

  /**
   * The message being read failed to parse with `error`. Before the
   * probes, a response being dropped may: ASE cuts a text value it was
   * converting short, and what follows it in the message is out of place
   * (03 §8.1); the rest of it is looked at only for the acknowledgement
   * at its end. Returns whether that is so; anything else must parse.
   */
  unparsable(error: unknown): boolean {
    if (this.probes.length > 0) return false;
    this.unreadable = error;
    return true;
  }

  /** A token of the response being dropped, or of a probe's answer. */
  token(token: Token): void {
    if (isDone(token)) {
      if (isAttentionAck(token)) {
        this.acked = true;
        this.ack = token;
      }
      return;
    }
    const probe = probeAnswered(token);
    if (probe !== undefined) this.answer = probe;
  }

  /**
   * A message has ended, its last bytes `tail`. Throws when it can't be
   * read and doesn't end with the acknowledgement, or when the server
   * answers none of the probes.
   *
   * First the response is dropped up to the message with the
   * acknowledgement (03 §8.2). A message without it is the request's own
   * response, complete before the attention reached the server: the
   * acknowledgement follows in a message of its own.
   *
   * Then the probes (03 §8.4). After the acknowledgement ASE may send one
   * more DONE unasked (15.7), or throw away the next request and answer it
   * with a bare DONE (16.0 any request, 15.7 a language one): taken for
   * the next request's response, either would leave every later request
   * one answer out of step, or lose a statement without a word. So a
   * probe goes out, whose answer names it, and another for every message
   * that answers none; once one is answered, only the answers to the
   * probes sent after it are still due.
   */
  messageEnd(tail: Buffer): CancelStep {
    let last: DoneToken | undefined;
    let resetParser = false;
    if (this.probes.length === 0) {
      // The acknowledgement ends its message, readable or not.
      const ack = attentionAck(tail, this.options.byteOrder);
      if (ack !== undefined) {
        this.acked = true;
        this.ack = ack;
        if (this.unreadable !== undefined) last = ack;
      } else if (this.unreadable !== undefined) {
        throw this.unreadable;
      }
      if (this.unreadable !== undefined) {
        this.unreadable = undefined;
        resetParser = true;
      }
    }
    return { over: this.step(), last, resetParser };
  }

  private step(): boolean {
    const { probes, answer } = this;
    this.answer = undefined;
    if (probes.length === 0) {
      if (this.acked) this.probe();
      return false;
    }
    if (this.remaining === undefined) {
      const answered = answer === undefined ? -1 : probes.indexOf(answer);
      if (answered === -1) {
        if (probes.length === MAX_SYNC_PROBES) {
          throw new AseError(
            'EPROTOCOL',
            `the server answered none of the ${probes.length} requests sent to resynchronise after a cancel`,
          );
        }
        this.probe();
        return false;
      }
      this.remaining = probes.length - 1 - answered;
    } else {
      this.remaining -= 1;
    }
    return this.remaining === 0;
  }

  private probe(): void {
    this.probes.push(this.options.probe());
  }

  /** The cancel is over, or the connection gone: no more timer. */
  stop(): void {
    clearTimeout(this.timer);
  }

  /**
   * What the request fails with: {@link reason}, saying also that the
   * cancel cost the transaction when one was open before (`wasOpen`), isn't
   * now (`isOpen`), and the acknowledgement says it was aborted (03 §8.3).
   * Stopping a statement that was changing data can cost the whole
   * transaction, and the server says so nowhere but in that DONE.
   */
  failure(wasOpen: boolean, isOpen: boolean): AseError {
    const rolledBack = wasOpen && !isOpen && this.ack?.tranState === TranState.ABORTED;
    return rolledBack ? withRollback(this.reason) : this.reason;
  }
}

/**
 * `reason`, saying also that the cancel cost the open transaction: the
 * same code and cause, for a caller who would otherwise carry on as if
 * the transaction's earlier work were still there.
 */
function withRollback(reason: AseError): AseError {
  const message = `${reason.message}; the transaction that was open has been rolled back`;
  return new AseError(reason.code, message, { cause: reason.cause });
}

/** A DONE token's length, its token byte included (03 §5.5). */
const DONE_LENGTH = 9;

/** The last bytes of a message, up to a DONE token's worth, after `payload` is added to it. */
export function messageTail(tail: Buffer, payload: Buffer): Buffer {
  if (payload.length >= DONE_LENGTH) return payload.subarray(payload.length - DONE_LENGTH);
  return Buffer.concat([tail, payload]).subarray(-DONE_LENGTH);
}

/**
 * The DONE, DONEPROC or DONEINPROC with ATTN that a message's last bytes
 * are, if they are one: a cancel's acknowledgement, which ASE puts at the
 * very end of the message even when what comes before can't be parsed
 * (03 §8.1).
 */
function attentionAck(tail: Buffer, byteOrder: ByteOrder): DoneToken | undefined {
  if (tail.length !== DONE_LENGTH) return undefined;
  const code = tail[0];
  const type =
    code === TokenCode.DONE
      ? 'DONE'
      : code === TokenCode.DONEPROC
        ? 'DONEPROC'
        : code === TokenCode.DONEINPROC
          ? 'DONEINPROC'
          : undefined;
  if (type === undefined) return undefined;
  const le = byteOrder === 'le';
  const status = le ? tail.readUInt16LE(1) : tail.readUInt16BE(1);
  if ((status & DoneStatus.ATTN) === 0) return undefined;
  const tranState = le ? tail.readUInt16LE(3) : tail.readUInt16BE(3);
  const count = le ? tail.readInt32LE(5) : tail.readInt32BE(5);
  return { type, status, tranState, count };
}

/** The number of the probe `token` answers: error 137 for a probe's variable. */
function probeAnswered(token: Token): number | undefined {
  const message = serverMessage(token);
  if (message?.number !== UNDECLARED_VARIABLE) return undefined;
  const probe = SYNC_ANSWER.exec(message.message)?.[1];
  return probe === undefined ? undefined : Number(probe);
}
