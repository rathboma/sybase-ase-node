import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ByteReader } from '../../../../src/protocol/bytes/byte-reader.ts';
import { ByteWriter } from '../../../../src/protocol/bytes/byte-writer.ts';
import { parseAllSplits } from '../../../helpers/chunked.ts';
import { caseBytes, caseName, FIXED_CASES, type FixedMethod, ORDERS, writeFixed } from './cases.ts';

const hex = (writer: ByteWriter): string => writer.toBuffer().toString('hex');

describe.each(ORDERS)('ByteWriter (%s)', (order) => {
  it.each(FIXED_CASES.map((c) => [caseName(c), c] as const))('%s', (_, c) => {
    const writer = new ByteWriter(order);
    writeFixed(writer, c.method, c.value);
    expect(writer.toBuffer()).toStrictEqual(caseBytes(c, order));
    expect(writer.length).toBe(caseBytes(c, order).length);
  });

  it('rejects out-of-range integers and writes nothing', () => {
    const writer = new ByteWriter(order);
    writer.u8(1);
    const bad: [FixedMethod, number | bigint][] = [
      ['u8', 256],
      ['u8', -1],
      ['i8', 128],
      ['i8', -129],
      ['u16', 0x10000],
      ['i16', -32769],
      ['u32', 2 ** 32],
      ['i32', 2 ** 31],
      ['u64', 2n ** 64n],
      ['u64', -1n],
      ['i64', 2n ** 63n],
      ['i64', -(2n ** 63n) - 1n],
    ];
    for (const [method, value] of bad) {
      expect(() => writeFixed(writer, method, value), `${method}(${value})`).toThrow(RangeError);
    }
    expect(() => writer.u16be(-1)).toThrow(RangeError);
    expect(hex(writer)).toBe('01');
  });

  it('u16be writes big-endian whatever the session order', () => {
    expect(hex(new ByteWriter(order).u16be(0x0102).u16be(0xffff))).toBe('0102ffff');
  });

  describe('bigUintBE', () => {
    it('writes a NUMERIC magnitude the same in both orders (02 §3.8)', () => {
      // numeric(10,2) 12345678.90 and decimal(38,0) 10^38-1, as sent by ASE.
      const writer = new ByteWriter(order);
      writer.u8(6).u8(0).bigUintBE(1234567890n, 5);
      writer
        .u8(0x11)
        .u8(0)
        .bigUintBE(10n ** 38n - 1n, 16);
      expect(hex(writer)).toBe('060000499602d2' + '11004b3b4ca85a86c47a098a223fffffffff');
    });

    it('pads with leading zeros and handles zero lengths', () => {
      const writer = new ByteWriter(order);
      writer.bigUintBE(1n, 4).bigUintBE(0n, 0).bigUintBE(0n, 2);
      expect(hex(writer)).toBe('000000010000');
    });

    it('rejects values that do not fit, negatives and bad lengths', () => {
      const writer = new ByteWriter(order);
      expect(() => writer.bigUintBE(256n, 1)).toThrow(RangeError);
      expect(() => writer.bigUintBE(1n, 0)).toThrow(RangeError);
      expect(() => writer.bigUintBE(-1n, 4)).toThrow(RangeError);
      expect(() => writer.bigUintBE(1n, -1)).toThrow(RangeError);
      expect(() => writer.bigUintBE(1n, 1.5)).toThrow(RangeError);
      expect(writer.bigUintBE(2n ** 128n - 1n, 16).length).toBe(16);
    });
  });

  it('bytes() appends a copy', () => {
    const data = new Uint8Array([1, 2, 3]);
    const writer = new ByteWriter(order).bytes(data).bytes(new Uint8Array(0));
    data.fill(0);
    expect(hex(writer)).toBe('010203');
  });

  it('zeros() pads, even over bytes a smaller buffer held before growing', () => {
    const writer = new ByteWriter(order, 8);
    writer.bytes(Buffer.alloc(8, 0xff));
    writer.zeros(20).zeros(0).u8(0xee);
    expect(hex(writer)).toBe(`${'ff'.repeat(8)}${'00'.repeat(20)}ee`);
    expect(() => writer.zeros(-1)).toThrow(RangeError);
  });

  it('setU16 and setU32 patch earlier lengths in session order', () => {
    const writer = new ByteWriter(order);
    writer.u8(0xe2).u16(0).u32(0).u8(0xaa);
    writer.setU16(1, 0x0102).setU32(3, 0x03040506);
    const expected = order === 'le' ? 'e2' + '0201' + '06050403' + 'aa' : 'e2010203040506aa';
    expect(hex(writer)).toBe(expected);
  });

  it('setU16 and setU32 refuse offsets outside what was written', () => {
    const writer = new ByteWriter(order).u8(0).u8(0).u8(0);
    expect(() => writer.setU16(2, 1)).toThrow(RangeError);
    expect(() => writer.setU32(0, 1)).toThrow(RangeError);
    expect(() => writer.setU16(-1, 1)).toThrow(RangeError);
    expect(() => writer.setU16(0, 0x10000)).toThrow(RangeError);
    expect(hex(writer)).toBe('000000');
  });

  it('grows past its initial capacity, keeping what was written', () => {
    const writer = new ByteWriter(order, 1);
    for (let i = 0; i < 1000; i++) writer.u32(i);
    const reader = new ByteReader(order);
    reader.push(writer.toBuffer());
    for (let i = 0; i < 1000; i++) expect(reader.u32()).toBe(i);
    expect(reader.available()).toBe(0);
  });

  it('toBuffer() is a view of the bytes written so far', () => {
    const writer = new ByteWriter(order);
    expect(writer.toBuffer()).toHaveLength(0);
    writer.u16(0);
    const view = writer.toBuffer();
    writer.setU16(0, 0xffff);
    expect(view.toString('hex')).toBe('ffff');
  });
});

describe('ByteWriter → ByteReader round trip', () => {
  type Item =
    | { method: FixedMethod | 'u16be'; value: number | bigint }
    | { method: 'bytes'; value: Uint8Array }
    | { method: 'bigUintBE'; value: bigint; n: number };

  const itemArb: fc.Arbitrary<Item> = fc.oneof(
    fc.record({ method: fc.constant('u8' as const), value: fc.integer({ min: 0, max: 255 }) }),
    fc.record({ method: fc.constant('i8' as const), value: fc.integer({ min: -128, max: 127 }) }),
    fc.record({ method: fc.constant('u16' as const), value: fc.integer({ min: 0, max: 0xffff }) }),
    fc.record({
      method: fc.constant('u16be' as const),
      value: fc.integer({ min: 0, max: 0xffff }),
    }),
    fc.record({
      method: fc.constant('i16' as const),
      value: fc.integer({ min: -32768, max: 32767 }),
    }),
    fc.record({ method: fc.constant('u32' as const), value: fc.nat({ max: 0xffffffff }) }),
    fc.record({ method: fc.constant('i32' as const), value: fc.integer() }),
    fc.record({ method: fc.constant('u64' as const), value: fc.bigInt(0n, 2n ** 64n - 1n) }),
    fc.record({
      method: fc.constant('i64' as const),
      value: fc.bigInt(-(2n ** 63n), 2n ** 63n - 1n),
    }),
    fc.record({ method: fc.constant('f32' as const), value: fc.float() }),
    fc.record({ method: fc.constant('f64' as const), value: fc.double() }),
    fc.record({ method: fc.constant('bytes' as const), value: fc.uint8Array({ maxLength: 10 }) }),
    fc.integer({ min: 0, max: 17 }).chain((n) =>
      fc.record({
        method: fc.constant('bigUintBE' as const),
        value: fc.bigInt(0n, 2n ** BigInt(8 * n) - 1n),
        n: fc.constant(n),
      }),
    ),
  );

  function write(writer: ByteWriter, item: Item): void {
    if (item.method === 'bytes') writer.u8(item.value.length).bytes(item.value);
    else if (item.method === 'bigUintBE') writer.u8(item.n).bigUintBE(item.value, item.n);
    else if (item.method === 'u16be') writer.u16be(item.value as number);
    else writeFixed(writer, item.method, item.value);
  }

  function read(reader: ByteReader, item: Item): unknown {
    if (item.method === 'bytes') return new Uint8Array(reader.bytes(reader.u8()));
    if (item.method === 'bigUintBE') return reader.bigUintBE(reader.u8());
    return reader[item.method]();
  }

  it('reads back what was written, in both orders and every chunking', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ORDERS),
        fc.array(itemArb, { maxLength: 8 }),
        (order, items) => {
          const writer = new ByteWriter(order, 8);
          for (const item of items) write(writer, item);
          // Pushes all chunks then reads; NEED_MORE_DATA paths are covered by the reader tests.
          const got = parseAllSplits(writer.toBuffer(), (chunks) => {
            const reader = new ByteReader(order);
            for (const chunk of chunks) reader.push(chunk);
            const values = items.map((item) => read(reader, item));
            expect(reader.available()).toBe(0);
            return values;
          });
          expect(got).toStrictEqual(items.map((item) => item.value));
        },
      ),
      { numRuns: 300 },
    );
  });
});
