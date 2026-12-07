// Synchronous reads across a list of received chunks (docs/ARCHITECTURE.md
// "Bytes"). Nothing is concatenated: a read that fits in one chunk reads it
// in place, and only a value straddling two chunks is gathered. When the
// bytes aren't there yet a read throws NEED_MORE_DATA without moving, and a
// parser that read part of a token rewinds to its mark() and tries again
// after the next push().

/**
 * Byte order of multi-byte numbers. The login record picks it for the whole
 * session (docs/protocol/02 §3.1); we send little-endian, jConnect sends
 * big-endian. The packet header and NUMERIC magnitudes ignore it: use the
 * `...be` methods for those.
 */
export type ByteOrder = 'le' | 'be';

/**
 * Thrown by a read when fewer bytes are buffered than it needs. A frozen
 * singleton rather than an `Error`, so throwing it captures no stack.
 * Compare by identity, or with {@link isNeedMoreData}.
 */
export interface NeedMoreData {
  readonly name: 'NEED_MORE_DATA';
}

export const NEED_MORE_DATA: NeedMoreData = Object.freeze({ name: 'NEED_MORE_DATA' });

export function isNeedMoreData(thrown: unknown): thrown is NeedMoreData {
  return thrown === NEED_MORE_DATA;
}

const EMPTY: Buffer = Buffer.alloc(0);

/**
 * Reads numbers and byte runs from chunks pushed as they arrive.
 *
 * Every read is all-or-nothing: it either consumes exactly its bytes or
 * throws `NEED_MORE_DATA` and leaves the position alone. A parser reading
 * several values brackets them with `mark()`, then `commit()` on success or
 * `reset()` on `NEED_MORE_DATA`. Call `compact()` now and then (after a
 * committed token, say) to let go of chunks that have been read.
 */
export class ByteReader {
  readonly byteOrder: ByteOrder;
  private readonly le: boolean;
  private readonly chunks: Buffer[] = [];
  // The position: chunks[index] at offset. A chunk read to its end stays
  // current (offset === chunk.length) until the next read moves on, and
  // index is -1, with chunk EMPTY, before the first chunk.
  private index = -1;
  private chunk: Buffer = EMPTY;
  private offset = 0;
  /** Unread bytes from the position to the end of the last chunk. */
  private remaining = 0;
  private marked = false;
  private markIndex = -1;
  private markOffset = 0;
  private markRemaining = 0;
  /** How many bytes the last read that threw `NEED_MORE_DATA` lacked. */
  private lacked = 0;
  /** Where the last fixed-size read's bytes are: a chunk, or `scratch` if they straddled two. */
  private src: Buffer = EMPTY;
  private readonly scratch: Buffer = Buffer.alloc(8);

  constructor(byteOrder: ByteOrder = 'le') {
    this.byteOrder = byteOrder;
    this.le = byteOrder === 'le';
  }

  /** Appends received bytes. The reader keeps a reference: don't modify the chunk afterwards. */
  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.remaining += chunk.length;
    if (this.marked) this.markRemaining += chunk.length;
  }

  /** Bytes that can be read without `NEED_MORE_DATA`. */
  available(): number {
    return this.remaining;
  }

  /**
   * How many more bytes the last read that threw `NEED_MORE_DATA` needed:
   * at least 1. A parser that rewinds can wait for that many before it
   * tries again.
   */
  shortfall(): number {
    return this.lacked;
  }

  /** Remembers the position for `reset()`. Chunks from the mark on survive `compact()`. */
  mark(): void {
    this.marked = true;
    this.markIndex = this.index;
    this.markOffset = this.offset;
    this.markRemaining = this.remaining;
  }

  /** Moves back to the mark, which stays set until `commit()`. */
  reset(): void {
    if (!this.marked) throw new Error('ByteReader.reset() called without mark()');
    this.index = this.markIndex;
    this.chunk = this.index < 0 ? EMPTY : (this.chunks[this.index] as Buffer);
    this.offset = this.markOffset;
    this.remaining = this.markRemaining;
  }

  /** Forgets the mark: the bytes read since can no longer be re-read. */
  commit(): void {
    this.marked = false;
  }

  /** Drops the chunks wholly before the mark (or the position, when nothing is marked). */
  compact(): void {
    const first = this.marked ? this.markIndex : this.index;
    if (first < 0) return;
    const firstOffset = this.marked ? this.markOffset : this.offset;
    const drop = firstOffset === (this.chunks[first] as Buffer).length ? first + 1 : first;
    if (drop === 0) return;
    this.chunks.splice(0, drop);
    // A position at the end of a dropped chunk becomes "before the first chunk".
    this.index -= drop;
    if (this.index < 0) {
      this.index = -1;
      this.chunk = EMPTY;
      this.offset = 0;
    }
    if (this.marked) {
      this.markIndex -= drop;
      if (this.markIndex < 0) {
        this.markIndex = -1;
        this.markOffset = 0;
      }
    }
  }

  u8(): number {
    if (this.remaining === 0) this.short(1);
    this.remaining--;
    if (this.offset === this.chunk.length) this.nextChunk();
    return this.chunk[this.offset++] as number;
  }

  i8(): number {
    const at = this.take(1);
    return this.src.readInt8(at);
  }

  u16(): number {
    const at = this.take(2);
    return this.le ? this.src.readUInt16LE(at) : this.src.readUInt16BE(at);
  }

  i16(): number {
    const at = this.take(2);
    return this.le ? this.src.readInt16LE(at) : this.src.readInt16BE(at);
  }

  u32(): number {
    const at = this.take(4);
    return this.le ? this.src.readUInt32LE(at) : this.src.readUInt32BE(at);
  }

  i32(): number {
    const at = this.take(4);
    return this.le ? this.src.readInt32LE(at) : this.src.readInt32BE(at);
  }

  u64(): bigint {
    const at = this.take(8);
    return this.le ? this.src.readBigUInt64LE(at) : this.src.readBigUInt64BE(at);
  }

  i64(): bigint {
    const at = this.take(8);
    return this.le ? this.src.readBigInt64LE(at) : this.src.readBigInt64BE(at);
  }

  f32(): number {
    const at = this.take(4);
    return this.le ? this.src.readFloatLE(at) : this.src.readFloatBE(at);
  }

  f64(): number {
    const at = this.take(8);
    return this.le ? this.src.readDoubleLE(at) : this.src.readDoubleBE(at);
  }

  /** A big-endian u16 whatever the session order: the packet header's length (docs/protocol/01 §2). */
  u16be(): number {
    const at = this.take(2);
    return this.src.readUInt16BE(at);
  }

  /**
   * `n` bytes as an unsigned big-endian integer, whatever the session order:
   * the NUMERIC/DECIMAL magnitude (docs/protocol/02 §3.8).
   */
  bigUintBE(n: number): bigint {
    this.need(n);
    // Six bytes at a time: each fits a number exactly.
    let value = 0n;
    for (let left = n; left > 0; ) {
      const k = Math.min(left, 6);
      value = (value << BigInt(8 * k)) | BigInt(this.uintBE(k));
      left -= k;
    }
    return value;
  }

  /**
   * `n` (0-6) bytes as an unsigned big-endian integer, whatever the session
   * order: a NUMERIC magnitude small enough to be an exact number.
   */
  uintBE(n: number): number {
    if (n === 0) return 0;
    if (!(Number.isInteger(n) && n > 0 && n <= 6)) throw new RangeError(`invalid byte count: ${n}`);
    const at = this.take(n);
    return this.src.readUIntBE(at, n);
  }

  /** The next `n` bytes, copied. */
  bytes(n: number): Buffer {
    this.need(n);
    const out = Buffer.allocUnsafe(n);
    this.remaining -= n;
    this.move(n, out);
    return out;
  }

  /**
   * The next `n` bytes without copying when they lie in one chunk (a copy
   * when they straddle). The view shares memory with the pushed chunk.
   */
  view(n: number): Buffer {
    this.need(n);
    if (n > 0 && this.offset === this.chunk.length) this.nextChunk();
    const end = this.offset + n;
    if (end > this.chunk.length) return this.bytes(n);
    const out = this.chunk.subarray(this.offset, end);
    this.offset = end;
    this.remaining -= n;
    return out;
  }

  skip(n: number): void {
    this.need(n);
    this.remaining -= n;
    this.move(n, undefined);
  }

  private need(n: number): void {
    if (!(Number.isInteger(n) && n >= 0)) throw new RangeError(`invalid byte count: ${n}`);
    if (n > this.remaining) this.short(n);
  }

  private short(n: number): never {
    this.lacked = n - this.remaining;
    throw NEED_MORE_DATA;
  }

  private nextChunk(): void {
    this.chunk = this.chunks[++this.index] as Buffer;
    this.offset = 0;
  }

  /** Consumes `n` (1-8) bytes and returns their offset in `this.src`. */
  private take(n: number): number {
    if (n > this.remaining) this.short(n);
    this.remaining -= n;
    if (this.offset === this.chunk.length) this.nextChunk();
    const at = this.offset;
    if (at + n <= this.chunk.length) {
      this.offset = at + n;
      this.src = this.chunk;
      return at;
    }
    this.move(n, this.scratch);
    this.src = this.scratch;
    return 0;
  }

  /**
   * Moves the position forward `n` bytes, copying them into `target` if
   * given. The caller has checked and updated `remaining`.
   */
  private move(n: number, target: Buffer | undefined): void {
    let chunk = this.chunk;
    let offset = this.offset;
    let written = 0;
    while (written < n) {
      if (offset === chunk.length) {
        chunk = this.chunks[++this.index] as Buffer;
        offset = 0;
      }
      const count = Math.min(n - written, chunk.length - offset);
      if (target !== undefined) chunk.copy(target, written, offset, offset + count);
      offset += count;
      written += count;
    }
    this.chunk = chunk;
    this.offset = offset;
  }
}
