// Runs an incremental parser over every way of chunking its input that
// matters, and checks the results agree. Tokens and values straddle packet
// boundaries on the wire (docs/protocol/01 §2.3), so every parser test goes
// through here instead of feeding the input in one piece.

import { isDeepStrictEqual } from 'node:util';
import { expect } from 'vitest';

/** Feeds `chunks` to a fresh parser, in order, and returns what it produced. */
export type ChunkRunner<T> = (chunks: readonly Buffer[]) => T;

/** The shape of the incremental parsers: push bytes in, pull items out. */
export interface PushParser<T> {
  push(chunk: Buffer): void;
  /** The next complete item, or `undefined` until more bytes arrive. */
  next(): T | undefined;
}

/**
 * A `ChunkRunner` for a `PushParser`: makes a parser with `create`, pushes
 * each chunk and drains `next()` after every push. Returns all items.
 */
export function drainAll<T>(create: () => PushParser<T>): ChunkRunner<T[]> {
  return (chunks) => {
    const parser = create();
    const items: T[] = [];
    for (const chunk of chunks) {
      parser.push(chunk);
      for (let item = parser.next(); item !== undefined; item = parser.next()) items.push(item);
    }
    return items;
  };
}

type Outcome<T> = { value: T } | { thrown: unknown };

/**
 * Runs `run` over `input` fed (a) whole, (b) split into two chunks at every
 * byte boundary and (c) in 1-byte chunks, and asserts every run gives the
 * same result as the whole-input run. A run that throws must throw the same
 * error (same class, message and `code`), so error tests go through here
 * too.
 *
 * Returns the whole-input result, or rethrows its error, so it drops into
 * an ordinary assertion:
 *
 *     expect(parseAllSplits(bytes, drainAll(() => new Parser()))).toEqual([...]);
 *     expect(() => parseAllSplits(bad, drainAll(() => new Parser()))).toThrow(/EPROTOCOL/);
 *
 * Every chunk is a fresh copy, so a parser that keeps a chunk past `push()`
 * or reads beyond its bounds can't see its neighbours' bytes.
 */
export function parseAllSplits<T>(input: Uint8Array, run: ChunkRunner<T>): T {
  const whole = attempt(run, [copy(input, 0, input.length)]);
  for (let at = 1; at < input.length; at++) {
    const chunks = [copy(input, 0, at), copy(input, at, input.length)];
    expectSameOutcome(attempt(run, chunks), whole, `split at byte ${at} of ${input.length}`);
  }
  if (input.length > 2) {
    const bytes = Array.from({ length: input.length }, (_, i) => copy(input, i, i + 1));
    expectSameOutcome(attempt(run, bytes), whole, `1-byte chunks (${input.length} bytes)`);
  }
  if ('thrown' in whole) throw whole.thrown;
  return whole.value;
}

function copy(input: Uint8Array, start: number, end: number): Buffer {
  return Buffer.from(input.subarray(start, end));
}

function attempt<T>(run: ChunkRunner<T>, chunks: Buffer[]): Outcome<T> {
  try {
    return { value: run(chunks) };
  } catch (thrown) {
    return { thrown };
  }
}

function expectSameOutcome<T>(actual: Outcome<T>, expected: Outcome<T>, label: string): void {
  const [a, b] = [comparable(actual), comparable(expected)];
  // Node's comparison first: Vitest's walks a Buffer byte by byte, which
  // takes minutes over every split of a response with a LOB in it. Equal
  // to Node is equal to Vitest; Vitest reports the difference otherwise.
  if (isDeepStrictEqual(a, b)) return;
  expect(a, `${label} differs from the whole-input run`).toStrictEqual(b);
}

// Errors compare by class, message and code (a stack trace or an identity
// check would never match). Anything else that is thrown, such as a leaked
// NEED_MORE_DATA sentinel, compares as is.
function comparable<T>(outcome: Outcome<T>): Outcome<T> | { error: Record<string, unknown> } {
  if (!('thrown' in outcome) || !(outcome.thrown instanceof Error)) return outcome;
  const { thrown } = outcome;
  return {
    error: {
      class: thrown.constructor.name,
      message: thrown.message,
      code: (thrown as { code?: unknown }).code,
    },
  };
}
