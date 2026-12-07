import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type ByteOrder,
  ByteReader,
  isNeedMoreData,
  NEED_MORE_DATA,
} from '../../../../src/protocol/bytes/byte-reader.ts';
import { drainAll, type PushParser, parseAllSplits } from '../../../helpers/chunked.ts';
import { caseBytes, caseName, FIXED_CASES, type FixedMethod, ORDERS } from './cases.ts';

type Read = (reader: ByteReader) => unknown;

/**
 * Parses back-to-back records, each a fixed list of reads, the way the
 * token parser will: mark, read the whole record, commit and compact; on
 * NEED_MORE_DATA reset and wait for the next push.
 */
class RecordParser implements PushParser<unknown[]> {
  readonly reader: ByteReader;
  private readonly reads: readonly Read[];

  constructor(order: ByteOrder, reads: readonly Read[]) {
    this.reader = new ByteReader(order);
    this.reads = reads;
  }

  push(chunk: Buffer): void {
    this.reader.push(chunk);
  }

  next(): unknown[] | undefined {
    if (this.reader.available() === 0) return undefined;
    this.reader.mark();
    try {
      const record = this.reads.map((read) => read(this.reader));
      this.reader.commit();
      this.reader.compact();
      return record;
    } catch (thrown) {
      if (!isNeedMoreData(thrown)) throw thrown;
      this.reader.reset();
      return undefined;
    }
  }
}

function records(order: ByteOrder, input: Uint8Array, ...reads: Read[]): unknown[][] {
  return parseAllSplits(
    input,
    drainAll(() => new RecordParser(order, reads)),
  );
}

function readerWith(order: ByteOrder, ...chunks: (string | number[])[]): ByteReader {
  const reader = new ByteReader(order);
  for (const chunk of chunks) {
    reader.push(typeof chunk === 'string' ? Buffer.from(chunk, 'hex') : Buffer.from(chunk));
  }
  return reader;
}

function readFixed(reader: ByteReader, method: FixedMethod): number | bigint {
  return reader[method]();
}

/** `toThrow()` wants an Error; NEED_MORE_DATA is checked by identity. */
function expectNeedMore(read: () => unknown): void {
  let thrown: unknown;
  try {
    read();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBe(NEED_MORE_DATA);
}

describe('NEED_MORE_DATA', () => {
  it('is a frozen singleton, not an Error', () => {
    expect(Object.isFrozen(NEED_MORE_DATA)).toBe(true);
    expect(NEED_MORE_DATA).not.toBeInstanceOf(Error);
    expect(isNeedMoreData(NEED_MORE_DATA)).toBe(true);
    expect(isNeedMoreData({ name: 'NEED_MORE_DATA' })).toBe(false);
    expect(isNeedMoreData(new Error('NEED_MORE_DATA'))).toBe(false);
  });
});

describe.each(ORDERS)('ByteReader (%s)', (order) => {
  describe('fixed-size reads', () => {
    it.each(FIXED_CASES.map((c) => [caseName(c), c] as const))('%s', (_, c) => {
      const bytes = caseBytes(c, order);
      // Two tagged records, so every split lands inside one value or the other.
      const input = Buffer.concat([Buffer.from([0xa1]), bytes, Buffer.from([0xb2]), bytes]);
      const got = records(
        order,
        input,
        (r) => r.u8(),
        (r) => readFixed(r, c.method),
      );
      expect(got).toStrictEqual([
        [0xa1, c.value],
        [0xb2, c.value],
      ]);
    });

    it('reads a mixed sequence across every split', () => {
      const methods: FixedMethod[] = ['u8', 'i16', 'u32', 'f64', 'i8', 'u64', 'f32', 'i32', 'u16'];
      const cases = methods.map((m) => FIXED_CASES.filter((c) => c.method === m).at(-1));
      const input = Buffer.concat(cases.map((c) => (c ? caseBytes(c, order) : Buffer.alloc(0))));
      const reads = methods.map((m) => (r: ByteReader) => readFixed(r, m));
      const got = records(order, input, ...reads);
      expect(got).toStrictEqual([cases.map((c) => c?.value)]);
    });

    it.each(FIXED_CASES.filter((c, i, all) => all.findIndex((d) => d.method === c.method) === i))(
      '$method throws NEED_MORE_DATA one byte short and does not move',
      (c) => {
        const bytes = caseBytes(c, order);
        const reader = new ByteReader(order);
        expectNeedMore(() => readFixed(reader, c.method));
        // One byte short, in two chunks where there are enough bytes.
        const short = bytes.subarray(0, bytes.length - 1);
        if (short.length > 0) reader.push(short.subarray(0, 1));
        if (short.length > 1) reader.push(short.subarray(1));
        expect(reader.available()).toBe(short.length);
        expectNeedMore(() => readFixed(reader, c.method));
        expect(reader.available()).toBe(short.length);
        reader.push(bytes.subarray(bytes.length - 1));
        expect(Object.is(readFixed(reader, c.method), c.value)).toBe(true);
        expect(reader.available()).toBe(0);
      },
    );
  });

  describe('big-endian helpers', () => {
    it('u16be reads big-endian whatever the session order', () => {
      expect(records(order, Buffer.from('0102ff00', 'hex'), (r) => r.u16be())).toStrictEqual([
        [0x0102],
        [0xff00],
      ]);
    });

    it('bigUintBE reads a NUMERIC magnitude the same in both orders (02 §3.8)', () => {
      // numeric(10,2) 12345678.90 and -0.01, decimal(38,0) 10^38-1: len, sign, magnitude.
      const input = Buffer.from(
        '060000499602d2' + '06010000000001' + '11004b3b4ca85a86c47a098a223fffffffff',
        'hex',
      );
      const got = parseAllSplits(
        input,
        drainAll(
          () =>
            new RecordParser(order, [
              (r) => {
                const length = r.u8();
                return [r.u8(), r.bigUintBE(length - 1)];
              },
            ]),
        ),
      );
      expect(got).toStrictEqual([[[0, 1234567890n]], [[1, 1n]], [[0, 10n ** 38n - 1n]]]);
    });

    it('uintBE reads 1 to 6 bytes big-endian whatever the session order', () => {
      const input = Buffer.from(
        'ff' + '0102' + '010203' + '01020304' + 'ffffffffff' + 'ffffffffffff',
        'hex',
      );
      const got = records(
        order,
        input,
        (r) => r.uintBE(1),
        (r) => r.uintBE(2),
        (r) => r.uintBE(3),
        (r) => r.uintBE(4),
        (r) => r.uintBE(5),
        (r) => r.uintBE(6),
      );
      expect(got).toStrictEqual([[0xff, 0x0102, 0x010203, 0x01020304, 2 ** 40 - 1, 2 ** 48 - 1]]);
    });

    it('uintBE(0) is 0, more than 6 bytes is refused, and uintBE is all-or-nothing', () => {
      const reader = readerWith(order, 'ff', 'ff');
      expect(reader.uintBE(0)).toBe(0);
      expect(() => reader.uintBE(7)).toThrow(RangeError);
      expectNeedMore(() => reader.uintBE(3));
      expect(reader.available()).toBe(2);
      expect(reader.uintBE(2)).toBe(0xffff);
    });

    it('bigUintBE agrees with a byte-at-a-time model for every length up to 17', () => {
      fc.assert(
        fc.property(fc.uint8Array({ minLength: 0, maxLength: 17 }), (bytes) => {
          const reader = readerWith(order, [...bytes]);
          let model = 0n;
          for (const byte of bytes) model = (model << 8n) | BigInt(byte);
          expect(reader.bigUintBE(bytes.length)).toBe(model);
          expect(reader.available()).toBe(0);
        }),
      );
    });

    it('bigUintBE(0) is 0n and bigUintBE is all-or-nothing', () => {
      const reader = readerWith(order, 'ffff');
      expect(reader.bigUintBE(0)).toBe(0n);
      expectNeedMore(() => reader.bigUintBE(3));
      expect(reader.available()).toBe(2);
      expect(reader.bigUintBE(2)).toBe(0xffffn);
    });
  });

  describe('bytes, view and skip', () => {
    it('reads length-prefixed runs across every split', () => {
      const input = Buffer.from('03616263' + '00' + '0578797a2122' + '02ff01', 'hex');
      const run: Read = (r) => r.bytes(r.u8()).toString('hex');
      const view: Read = (r) => r.view(r.u8()).toString('hex');
      const skip: Read = (r) => r.skip(r.u8());
      expect(records(order, input, run)).toStrictEqual([
        ['616263'],
        [''],
        ['78797a2122'],
        ['ff01'],
      ]);
      expect(records(order, input, view)).toStrictEqual([
        ['616263'],
        [''],
        ['78797a2122'],
        ['ff01'],
      ]);
      expect(records(order, input, skip, (r) => r.u8())).toStrictEqual([
        [undefined, 0],
        [undefined, 2],
      ]);
    });

    it('bytes() copies', () => {
      const chunk = Buffer.from('010203', 'hex');
      const reader = new ByteReader(order);
      reader.push(chunk);
      const got = reader.bytes(2);
      chunk.fill(0);
      expect(got.toString('hex')).toBe('0102');
    });

    it('view() shares memory inside one chunk and copies across chunks', () => {
      const first = Buffer.from('010203', 'hex');
      const second = Buffer.from('0405', 'hex');
      const reader = new ByteReader(order);
      reader.push(first);
      reader.push(second);
      const inside = reader.view(2);
      const across = reader.view(2);
      expect(inside.toString('hex')).toBe('0102');
      expect(across.toString('hex')).toBe('0304');
      first.fill(0);
      second.fill(0);
      expect(inside.toString('hex')).toBe('0000');
      expect(across.toString('hex')).toBe('0304');
    });

    it('view() at the end of one chunk reads the next one in place', () => {
      const second = Buffer.from('0405', 'hex');
      const reader = readerWith(order, '0102');
      reader.push(second);
      reader.skip(2);
      const view = reader.view(2);
      expect(view.buffer).toBe(second.buffer);
      expect(view.byteOffset).toBe(second.byteOffset);
    });

    it('reads zero bytes anywhere, including from an empty reader', () => {
      const reader = new ByteReader(order);
      expect(reader.bytes(0)).toHaveLength(0);
      expect(reader.view(0)).toHaveLength(0);
      reader.skip(0);
      reader.push(Buffer.from('01', 'hex'));
      reader.skip(1);
      expect(reader.view(0)).toHaveLength(0);
      expect(reader.available()).toBe(0);
    });

    it('throws NEED_MORE_DATA without moving when the run is incomplete', () => {
      const reader = readerWith(order, '0102', '03');
      for (const read of [() => reader.bytes(4), () => reader.view(4), () => reader.skip(4)]) {
        expectNeedMore(read);
        expect(reader.available()).toBe(3);
      }
      reader.skip(1);
      expect(reader.view(2).toString('hex')).toBe('0203');
    });

    it('shortfall() says how many more bytes the last incomplete read needed', () => {
      const reader = readerWith(order, '0102', '03');
      expectNeedMore(() => reader.skip(10));
      expect(reader.shortfall()).toBe(7);
      expectNeedMore(() => reader.bytes(4));
      expect(reader.shortfall()).toBe(1);
      reader.skip(2);
      expectNeedMore(() => reader.u32());
      expect(reader.shortfall()).toBe(3);
      reader.skip(1);
      expectNeedMore(() => reader.u8());
      expect(reader.shortfall()).toBe(1);
    });

    it('rejects negative and fractional counts', () => {
      const reader = readerWith(order, '0102');
      for (const n of [-1, 1.5, Number.NaN]) {
        expect(() => reader.bytes(n)).toThrow(RangeError);
        expect(() => reader.view(n)).toThrow(RangeError);
        expect(() => reader.skip(n)).toThrow(RangeError);
        expect(() => reader.bigUintBE(n)).toThrow(RangeError);
      }
      expect(reader.available()).toBe(2);
    });

    it('ignores empty chunks', () => {
      const reader = readerWith(order, '', '01', '', '', '02', '');
      expect(reader.u16()).toBe(order === 'le' ? 0x0201 : 0x0102);
    });
  });

  describe('mark, reset and commit', () => {
    it('reset() returns to the exact mark after NEED_MORE_DATA', () => {
      const reader = readerWith(order, '0a0b', '0c');
      expect(reader.u8()).toBe(0x0a);
      reader.mark();
      expect(reader.u8()).toBe(0x0b);
      expectNeedMore(() => reader.u32());
      reader.reset();
      expect(reader.available()).toBe(2);
      expect(reader.u8()).toBe(0x0b);
    });

    it('reset() sees bytes pushed after the mark', () => {
      const reader = readerWith(order, '0102');
      reader.mark();
      reader.skip(2);
      reader.push(Buffer.from('0304', 'hex'));
      reader.reset();
      expect(reader.available()).toBe(4);
      expect(reader.bytes(4).toString('hex')).toBe('01020304');
    });

    it('keeps the mark until commit()', () => {
      const reader = readerWith(order, '010203');
      reader.mark();
      reader.skip(2);
      reader.reset();
      reader.skip(3);
      reader.reset();
      expect(reader.available()).toBe(3);
      reader.commit();
      expect(() => reader.reset()).toThrow(/without mark/);
    });

    it('reset() without mark() is an error', () => {
      expect(() => new ByteReader(order).reset()).toThrow(/without mark/);
    });

    it('marks before the first chunk', () => {
      const reader = new ByteReader(order);
      reader.mark();
      expectNeedMore(() => reader.u8());
      reader.push(Buffer.from('0102', 'hex'));
      expect(reader.u16be()).toBe(0x0102);
      reader.reset();
      expect(reader.u8()).toBe(1);
    });
  });

  describe('compact', () => {
    // compact() has no observable effect on reads; peek at the chunk list
    // to check it actually lets go of memory.
    const chunkCount = (reader: ByteReader): number =>
      (reader as unknown as { chunks: Buffer[] }).chunks.length;

    it('drops fully read chunks and keeps the partly read one', () => {
      const reader = readerWith(order, '01', '0203', '0405');
      reader.skip(2);
      reader.compact();
      expect(chunkCount(reader)).toBe(2);
      expect(reader.bytes(3).toString('hex')).toBe('030405');
      reader.compact();
      expect(chunkCount(reader)).toBe(0);
      reader.push(Buffer.from('06', 'hex'));
      expect(reader.u8()).toBe(6);
    });

    it('keeps everything from the mark on', () => {
      const reader = readerWith(order, '01', '02', '03', '04');
      reader.skip(1);
      reader.mark();
      reader.skip(2);
      reader.compact();
      expect(chunkCount(reader)).toBe(3);
      reader.reset();
      expect(reader.bytes(3).toString('hex')).toBe('020304');
      reader.commit();
      reader.compact();
      expect(chunkCount(reader)).toBe(0);
    });

    it('keeps a chunk the mark sits at the end of until the mark moves on', () => {
      const reader = readerWith(order, '0102', '03');
      reader.skip(2);
      reader.mark();
      reader.skip(1);
      reader.compact();
      // The mark is at the end of the first chunk, which holds nothing unread.
      expect(chunkCount(reader)).toBe(1);
      reader.reset();
      expect(reader.u8()).toBe(3);
    });

    it('is a no-op on an empty reader', () => {
      const reader = new ByteReader(order);
      reader.compact();
      reader.mark();
      reader.compact();
      reader.push(Buffer.from('01', 'hex'));
      expect(reader.u8()).toBe(1);
    });
  });
});

describe('ByteReader against a model', () => {
  // Random chunkings and random sequences of reads, marks, resets, commits,
  // compactions and pushes, checked against a flat buffer with a cursor.
  // Covers "compact() never drops unread (or marked) bytes" and "a failed
  // read doesn't move" for every method.
  type Op =
    | { op: 'read'; method: FixedMethod | 'u16be' }
    | { op: 'run'; kind: 'bytes' | 'view' | 'skip' | 'bigUintBE'; n: number }
    | { op: 'mark' | 'reset' | 'commit' | 'compact' | 'push' };

  const fixedSizes: Record<FixedMethod | 'u16be', number> = {
    u8: 1,
    i8: 1,
    u16: 2,
    i16: 2,
    u16be: 2,
    u32: 4,
    i32: 4,
    f32: 4,
    u64: 8,
    i64: 8,
    f64: 8,
  };

  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({
      op: fc.constant('read' as const),
      method: fc.constantFrom(...(Object.keys(fixedSizes) as (FixedMethod | 'u16be')[])),
    }),
    fc.record({
      op: fc.constant('run' as const),
      kind: fc.constantFrom(
        'bytes' as const,
        'view' as const,
        'skip' as const,
        'bigUintBE' as const,
      ),
      n: fc.integer({ min: 0, max: 12 }),
    }),
    fc.record({ op: fc.constantFrom('mark' as const, 'reset' as const, 'commit' as const) }),
    fc.record({ op: fc.constantFrom('compact' as const, 'push' as const) }),
  );

  function modelRead(view: DataView, at: number, method: FixedMethod | 'u16be', le: boolean) {
    switch (method) {
      case 'u8':
        return view.getUint8(at);
      case 'i8':
        return view.getInt8(at);
      case 'u16':
        return view.getUint16(at, le);
      case 'i16':
        return view.getInt16(at, le);
      case 'u16be':
        return view.getUint16(at, false);
      case 'u32':
        return view.getUint32(at, le);
      case 'i32':
        return view.getInt32(at, le);
      case 'f32':
        return view.getFloat32(at, le);
      case 'u64':
        return view.getBigUint64(at, le);
      case 'i64':
        return view.getBigInt64(at, le);
      case 'f64':
        return view.getFloat64(at, le);
    }
  }

  function readerRun(reader: ByteReader, kind: 'bytes' | 'view' | 'skip' | 'bigUintBE', n: number) {
    switch (kind) {
      case 'bytes':
        return reader.bytes(n).toString('hex');
      case 'view':
        return reader.view(n).toString('hex');
      case 'skip':
        return reader.skip(n);
      case 'bigUintBE':
        return reader.bigUintBE(n);
    }
  }

  function modelRun(data: Buffer, kind: 'bytes' | 'view' | 'skip' | 'bigUintBE') {
    switch (kind) {
      case 'bytes':
      case 'view':
        return data.toString('hex');
      case 'skip':
        return undefined;
      case 'bigUintBE':
        return data.length === 0 ? 0n : BigInt(`0x${data.toString('hex')}`);
    }
  }

  it('agrees with the model', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ORDERS),
        fc.array(fc.uint8Array({ minLength: 0, maxLength: 9 }), { maxLength: 12 }),
        fc.array(opArb, { maxLength: 60 }),
        (order, chunks, ops) => {
          const le = order === 'le';
          const reader = new ByteReader(order);
          const all = Buffer.concat(chunks);
          const model = new DataView(all.buffer, all.byteOffset, all.byteLength);
          let pushed = 0;
          let nextChunk = 0;
          let pos = 0;
          let mark: number | undefined;
          const push = () => {
            const chunk = chunks[nextChunk++];
            if (chunk === undefined) return;
            reader.push(Buffer.from(chunk));
            pushed += chunk.length;
          };
          push();

          for (const op of ops) {
            switch (op.op) {
              case 'read': {
                const size = fixedSizes[op.method];
                if (pos + size > pushed) {
                  expectNeedMore(() => reader[op.method]());
                } else {
                  const got = reader[op.method]();
                  expect(got).toStrictEqual(modelRead(model, pos, op.method, le));
                  pos += size;
                }
                break;
              }
              case 'run':
                if (pos + op.n > pushed) {
                  expectNeedMore(() => readerRun(reader, op.kind, op.n));
                } else {
                  const got = readerRun(reader, op.kind, op.n);
                  expect(got).toStrictEqual(modelRun(all.subarray(pos, pos + op.n), op.kind));
                  pos += op.n;
                }
                break;
              case 'mark':
                reader.mark();
                mark = pos;
                break;
              case 'reset':
                if (mark === undefined) {
                  expect(() => reader.reset()).toThrow(/without mark/);
                } else {
                  reader.reset();
                  pos = mark;
                }
                break;
              case 'commit':
                reader.commit();
                mark = undefined;
                break;
              case 'compact':
                reader.compact();
                break;
              case 'push':
                push();
                break;
            }
            expect(reader.available()).toBe(pushed - pos);
          }
          // Whatever happened, everything from the mark (or the position) on is still there.
          if (mark !== undefined) {
            reader.reset();
            pos = mark;
          }
          expect(reader.bytes(pushed - pos)).toStrictEqual(all.subarray(pos, pushed));
        },
      ),
      { numRuns: 2000 },
    );
  });
});
