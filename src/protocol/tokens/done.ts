// TDS_DONE (0xFD), TDS_DONEPROC (0xFE) and TDS_DONEINPROC (0xFF): the end
// of a statement, a procedure or a request (docs/protocol/03 §5.5-5.6).

import { type ByteOrder, ByteReader } from '../bytes/byte-reader.ts';
import { TokenCode } from './index.ts';
import type { TokenDecoder } from './token-stream-parser.ts';

/** DONE status bits (03 §5.5). */
export const DoneStatus = {
  /** No bits: the last DONE of the request. */
  FINAL: 0x0000,
  /** More results follow in this response. */
  MORE: 0x0001,
  /** The statement failed. An EED with class above 10 normally precedes it. */
  ERROR: 0x0002,
  /** A transaction is open after this statement. */
  INXACT: 0x0004,
  /** Set on DONEPROC. */
  PROC: 0x0008,
  /** The count is valid. */
  COUNT: 0x0010,
  /** Acknowledges an attention (cancel). */
  ATTN: 0x0020,
  /** The spec's DONE_EVENT. ASE 16 sets it on every DONEINPROC, where it means nothing. */
  EVENT: 0x0040,
  /** go-dblib's name, tied to response capability 71; no visible effect on ASE 16. */
  CUMULATIVE: 0x0080,
} as const;

/**
 * DONE's transaction states as ASE 16 sends them (03 §5.5, LIVE), which
 * differ from the spec's table. Diagnostic only: use {@link inTransaction}
 * to tell whether a transaction is open. A DONE that ends EED extra data
 * carries 0.
 */
export const TranState = {
  IN_PROGRESS: 1,
  /** No transaction, or the last one committed. Also the login's state. */
  COMPLETED: 2,
  /** The transaction was aborted and rolled back, or explicitly rolled back. */
  ABORTED: 3,
  /** The statement was aborted; the transaction carries on. */
  STATEMENT_ABORTED: 4,
} as const;

export interface DoneToken {
  readonly type: 'DONE' | 'DONEPROC' | 'DONEINPROC';
  /** {@link DoneStatus} bits. */
  readonly status: number;
  /** One of {@link TranState}, or 0. */
  readonly tranState: number;
  /**
   * As sent. Only a row count when {@link DoneStatus.COUNT} is set (see
   * {@link rowCount}); otherwise it can be left over from an earlier
   * statement. The login's DONE carries the spid here (01 §6.2).
   */
  readonly count: number;
}

/** `u16 status`, `u16 tranState`, `i32 count`. */
function readDone(reader: ByteReader, type: DoneToken['type']): DoneToken {
  const status = reader.u16();
  const tranState = reader.u16();
  const count = reader.i32();
  return { type, status, tranState, count };
}

function decoder(type: DoneToken['type']): TokenDecoder<DoneToken> {
  return (reader: ByteReader) => readDone(reader, type);
}

export const decodeDone: TokenDecoder<DoneToken> = decoder('DONE');
export const decodeDoneProc: TokenDecoder<DoneToken> = decoder('DONEPROC');
export const decodeDoneInProc: TokenDecoder<DoneToken> = decoder('DONEINPROC');

/** A DONE token's length, its token byte included: the code and 8 fixed bytes (03 §5.5). */
export const DONE_LENGTH: number = 9;

const DONE_TYPES: ReadonlyMap<number, DoneToken['type']> = new Map([
  [TokenCode.DONE, 'DONE'],
  [TokenCode.DONEPROC, 'DONEPROC'],
  [TokenCode.DONEINPROC, 'DONEINPROC'],
]);

/**
 * The DONE, DONEPROC or DONEINPROC that `bytes` are, token byte first, or
 * `undefined` if they aren't exactly one: for reading the token that ends
 * a message from its last {@link DONE_LENGTH} bytes, without parsing what
 * comes before it (a cancel's acknowledgement, 03 §8.1).
 */
export function decodeDoneAt(bytes: Buffer, byteOrder: ByteOrder): DoneToken | undefined {
  if (bytes.length !== DONE_LENGTH) return undefined;
  const type = DONE_TYPES.get(bytes[0] as number);
  if (type === undefined) return undefined;
  const reader = new ByteReader(byteOrder);
  reader.push(bytes.subarray(1));
  return readDone(reader, type);
}

/** More results follow in this response: this isn't its last DONE. */
export function hasMore(done: DoneToken): boolean {
  return (done.status & DoneStatus.MORE) !== 0;
}

/** The statement failed. */
export function hasError(done: DoneToken): boolean {
  return (done.status & DoneStatus.ERROR) !== 0;
}

/** A transaction is open after the statement. */
export function inTransaction(done: DoneToken): boolean {
  return (done.status & DoneStatus.INXACT) !== 0;
}

/** The DONE acknowledges an attention: the request was cancelled. */
export function isAttentionAck(done: DoneToken): boolean {
  return (done.status & DoneStatus.ATTN) !== 0;
}

/** The rows the statement returned or changed, or `undefined` when the DONE has no count. */
export function rowCount(done: DoneToken): number | undefined {
  return (done.status & DoneStatus.COUNT) !== 0 ? done.count : undefined;
}
