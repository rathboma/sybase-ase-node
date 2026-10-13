// The encoding counterpart of ByteReader: a growable buffer with the same
// endian-aware methods (docs/ARCHITECTURE.md "Bytes").

import type { ByteOrder } from './byte-reader.ts';

/**
 * Appends numbers and byte runs in the session byte order. Out-of-range
 * values throw a `RangeError` and write nothing. Methods return the writer,
 * so calls chain.
 */
export class ByteWriter {
  readonly byteOrder: ByteOrder;
  private readonly le: boolean;
  private buf: Buffer;
  private end = 0;

  constructor(byteOrder: ByteOrder = 'le', initialCapacity = 256) {
    this.byteOrder = byteOrder;
    this.le = byteOrder === 'le';
    this.buf = Buffer.allocUnsafe(Math.max(initialCapacity, 8));
  }

  /** Bytes written so far. */
  get length(): number {
    return this.end;
  }

  u8(value: number): this {
    this.ensure(1);
    this.end = this.buf.writeUInt8(value, this.end);
    return this;
  }

  i8(value: number): this {
    this.ensure(1);
    this.end = this.buf.writeInt8(value, this.end);
    return this;
  }

  u16(value: number): this {
    this.ensure(2);
    this.end = this.le
      ? this.buf.writeUInt16LE(value, this.end)
      : this.buf.writeUInt16BE(value, this.end);
    return this;
  }

  i16(value: number): this {
    this.ensure(2);
    this.end = this.le
      ? this.buf.writeInt16LE(value, this.end)
      : this.buf.writeInt16BE(value, this.end);
    return this;
  }

  u32(value: number): this {
    this.ensure(4);
    this.end = this.le
      ? this.buf.writeUInt32LE(value, this.end)
      : this.buf.writeUInt32BE(value, this.end);
    return this;
  }

  i32(value: number): this {
    this.ensure(4);
    this.end = this.le
      ? this.buf.writeInt32LE(value, this.end)
      : this.buf.writeInt32BE(value, this.end);
    return this;
  }

  u64(value: bigint): this {
    this.ensure(8);
    this.end = this.le
      ? this.buf.writeBigUInt64LE(value, this.end)
      : this.buf.writeBigUInt64BE(value, this.end);
    return this;
  }

  i64(value: bigint): this {
    this.ensure(8);
    this.end = this.le
      ? this.buf.writeBigInt64LE(value, this.end)
      : this.buf.writeBigInt64BE(value, this.end);
    return this;
  }

  f32(value: number): this {
    this.ensure(4);
    this.end = this.le
      ? this.buf.writeFloatLE(value, this.end)
      : this.buf.writeFloatBE(value, this.end);
    return this;
  }

  f64(value: number): this {
    this.ensure(8);
    this.end = this.le
      ? this.buf.writeDoubleLE(value, this.end)
      : this.buf.writeDoubleBE(value, this.end);
    return this;
  }

  /** A big-endian u16 whatever the session order: the packet header's length (docs/protocol/01 §2). */
  u16be(value: number): this {
    this.ensure(2);
    this.end = this.buf.writeUInt16BE(value, this.end);
    return this;
  }

  /**
   * `value` as an `n`-byte unsigned big-endian integer, left-padded with
   * zeros, whatever the session order: the NUMERIC/DECIMAL magnitude
   * (docs/protocol/02 §3.8).
   */
  bigUintBE(value: bigint, n: number): this {
    if (!(Number.isInteger(n) && n >= 0)) throw new RangeError(`invalid byte count: ${n}`);
    if (value < 0n || value >> BigInt(8 * n) !== 0n) {
      throw new RangeError(`${value} does not fit in ${n} unsigned bytes`);
    }
    this.ensure(n);
    let rest = value;
    for (let at = this.end + n - 1; at >= this.end; at--) {
      this.buf[at] = Number(rest & 0xffn);
      rest >>= 8n;
    }
    this.end += n;
    return this;
  }

  /** Appends a copy of `data`. */
  bytes(data: Uint8Array): this {
    this.ensure(data.length);
    this.buf.set(data, this.end);
    this.end += data.length;
    return this;
  }

  /** Appends `n` zero bytes: padding, the writer's counterpart to `ByteReader.skip()`. */
  zeros(n: number): this {
    if (!(Number.isInteger(n) && n >= 0)) throw new RangeError(`invalid byte count: ${n}`);
    this.ensure(n);
    this.buf.fill(0, this.end, this.end + n);
    this.end += n;
    return this;
  }

  /** Overwrites a u16 written earlier at `offset`, in session order: a length known only later. */
  setU16(offset: number, value: number): this {
    this.checkWritten(offset, 2);
    if (this.le) this.buf.writeUInt16LE(value, offset);
    else this.buf.writeUInt16BE(value, offset);
    return this;
  }

  /** Overwrites a u32 written earlier at `offset`, in session order: a length known only later. */
  setU32(offset: number, value: number): this {
    this.checkWritten(offset, 4);
    if (this.le) this.buf.writeUInt32LE(value, offset);
    else this.buf.writeUInt32BE(value, offset);
    return this;
  }

  /**
   * The bytes written so far. No copy: the result shares memory with the
   * writer, so finish with it before writing more.
   */
  toBuffer(): Buffer {
    return this.buf.subarray(0, this.end);
  }

  private ensure(n: number): void {
    const needed = this.end + n;
    if (needed <= this.buf.length) return;
    const grown = Buffer.allocUnsafe(Math.max(needed, this.buf.length * 2));
    this.buf.copy(grown, 0, 0, this.end);
    this.buf = grown;
  }

  private checkWritten(offset: number, n: number): void {
    if (!(Number.isInteger(offset) && offset >= 0 && offset + n <= this.end)) {
      throw new RangeError(`offset ${offset} + ${n} is outside the ${this.end} bytes written`);
    }
  }
}
