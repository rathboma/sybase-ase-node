import { describe, expect, it } from 'vitest';
import { drainAll, type PushParser, parseAllSplits } from '../../helpers/chunked.ts';

// Toy format for the tests: items are a u16 big-endian length, then that many
// latin1 bytes.
function encode(...items: string[]): Buffer {
  return Buffer.concat(
    items.map((s) => {
      const body = Buffer.from(s, 'latin1');
      const head = Buffer.alloc(2);
      head.writeUInt16BE(body.length);
      return Buffer.concat([head, body]);
    }),
  );
}

/** Buffers everything and parses only complete items. */
class GoodParser implements PushParser<string> {
  private buffered = Buffer.alloc(0);

  push(chunk: Buffer): void {
    this.buffered = Buffer.concat([this.buffered, chunk]);
  }

  next(): string | undefined {
    if (this.buffered.length < 2) return undefined;
    const length = this.buffered.readUInt16BE(0);
    if (length > 1000) throw Object.assign(new Error(`item too long: ${length}`), { code: 'EBIG' });
    if (this.buffered.length < 2 + length) return undefined;
    const item = this.buffered.toString('latin1', 2, 2 + length);
    this.buffered = this.buffered.subarray(2 + length);
    return item;
  }
}

/**
 * Handles items whose body is split, but assumes the 2-byte length is never
 * split: when a chunk ends after the first length byte, that byte is lost.
 */
class SplitHeaderBug implements PushParser<string> {
  private buffered = Buffer.alloc(0);

  push(chunk: Buffer): void {
    const inBody = this.buffered.length >= 2;
    this.buffered = Buffer.concat([inBody ? this.buffered : Buffer.alloc(0), chunk]);
  }

  next(): string | undefined {
    if (this.buffered.length < 2) return undefined;
    const length = this.buffered.readUInt16BE(0);
    if (this.buffered.length < 2 + length) return undefined;
    const item = this.buffered.toString('latin1', 2, 2 + length);
    this.buffered = this.buffered.subarray(2 + length);
    return item;
  }
}

describe('parseAllSplits', () => {
  it('returns the result when every split agrees', () => {
    const input = encode('hello', '', 'world!');
    expect(
      parseAllSplits(
        input,
        drainAll(() => new GoodParser()),
      ),
    ).toEqual(['hello', '', 'world!']);
  });

  it('catches a parser that mishandles a split, and names the split', () => {
    const input = encode('ab', 'cd');
    // Whole, the buggy parser is fine.
    expect(drainAll(() => new SplitHeaderBug())([input])).toEqual(['ab', 'cd']);
    // Splitting between the two length bytes of the first item breaks it.
    expect(() =>
      parseAllSplits(
        input,
        drainAll(() => new SplitHeaderBug()),
      ),
    ).toThrow(/split at byte 1 of 8/);
  });

  it('catches a bug that only 1-byte chunks expose', () => {
    // Ignoring every push after the second passes all two-way splits.
    const twoPushesOnly = (chunks: readonly Buffer[]): string[] =>
      drainAll(() => new GoodParser())(chunks.slice(0, 2));
    expect(() => parseAllSplits(encode('xyz'), twoPushesOnly)).toThrow(/1-byte chunks/);
  });

  it('rethrows a consistent error from every split', () => {
    const input = Buffer.from([0xff, 0xff, 0x00]);
    expect(() =>
      parseAllSplits(
        input,
        drainAll(() => new GoodParser()),
      ),
    ).toThrow('item too long: 65535');
  });

  it('fails when only some splits throw', () => {
    const input = encode('abc');
    const throwsWhenSplit = (chunks: readonly Buffer[]): number => {
      if (chunks.length > 1) throw new Error('split!');
      return chunks.length;
    };
    expect(() => parseAllSplits(input, throwsWhenSplit)).toThrow(/split at byte 1 of 5/);
  });

  it('runs every split, each with its own copy of the input', () => {
    const input = encode('abcd');
    const original = Buffer.from(input);
    const runs: number[][] = [];
    parseAllSplits(input, (chunks) => {
      runs.push(chunks.map((c) => c.length));
      for (const chunk of chunks) chunk.fill(0xaa);
      return null;
    });
    expect(input).toEqual(original);
    expect(runs).toEqual([[6], [1, 5], [2, 4], [3, 3], [4, 2], [5, 1], [1, 1, 1, 1, 1, 1]]);
  });

  it('handles empty and 1-byte inputs', () => {
    expect(
      parseAllSplits(
        Buffer.alloc(0),
        drainAll(() => new GoodParser()),
      ),
    ).toEqual([]);
    expect(
      parseAllSplits(
        Buffer.from([0]),
        drainAll(() => new GoodParser()),
      ),
    ).toEqual([]);
  });
});
