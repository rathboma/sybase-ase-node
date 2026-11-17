// Shared by the fuzz tests (docs/TESTING.md §1): how many cases to run and
// from which seed, the ways an input is corrupted, and a time limit per
// case that stops even a synchronous infinite loop.
//
// By default every property runs a fixed number of cases from a fixed seed,
// so `npm test` is quick and the same everywhere. The opt-in long mode
// takes `FUZZ_RUNS` cases per property, from `FUZZ_SEED` when given (else a
// new seed each time):
//
//   FUZZ_RUNS=2000 npm run test:fuzz     # some five minutes
//
// A failure prints fast-check's seed and path; set `FUZZ_SEED` and
// `FUZZ_PATH` to replay that case alone.

import { createContext, Script } from 'node:vm';
import fc from 'fast-check';

/** The seed of every property when neither FUZZ_SEED nor FUZZ_RUNS is set. */
const DEFAULT_SEED = 0x5eed_0033;

function envInteger(name: string): number | undefined {
  const value = process.env[name];
  if (value === undefined || value === '') return undefined;
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`${name} must be an integer, not ${value}`);
  return number;
}

/** The long mode is on: FUZZ_RUNS is set. */
export const FUZZ_LONG: boolean = envInteger('FUZZ_RUNS') !== undefined;

/**
 * fast-check's parameters for a property that runs `runs` cases by
 * default: FUZZ_RUNS cases instead in the long mode, from FUZZ_SEED (and
 * FUZZ_PATH) when set, else from the fixed seed (a new one in the long
 * mode).
 */
export function fuzzParameters<T>(runs: number): fc.Parameters<T> {
  const seed = envInteger('FUZZ_SEED') ?? (FUZZ_LONG ? undefined : DEFAULT_SEED);
  const path = process.env.FUZZ_PATH;
  return {
    numRuns: envInteger('FUZZ_RUNS') ?? runs,
    ...(seed !== undefined && { seed }),
    ...(path !== undefined && path !== '' && { path }),
    // A failing case is reported as found: shrinking a stream of tokens
    // takes long, and the seed and path replay it.
    endOnFailure: true,
  };
}

/**
 * The time a test made of `cases` cases may take: generous by default, and
 * none in the long mode, where each case still has {@link withinTime}'s.
 */
export function fuzzTestTimeout(defaultMs: number): number {
  return FUZZ_LONG ? 0 : defaultMs;
}

const context = createContext({ run: undefined as (() => unknown) | undefined });
const callRun = new Script('run()');

/**
 * Calls `run` and returns what it returns, or throws if it takes over
 * `ms`. Node's vm watchdog terminates whatever JavaScript runs past the
 * limit, a synchronous infinite loop included, which a promise-based
 * timeout never could: the event loop would never get to it.
 */
export function withinTime<T>(ms: number, run: () => T): T {
  context.run = run;
  try {
    return callRun.runInContext(context, { timeout: ms }) as T;
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      throw new Error(`the case took over ${ms} ms: an infinite loop, or close to one`);
    }
    throw error;
  } finally {
    context.run = undefined;
  }
}

/** One change to a byte string. Positions are taken modulo its length when applied. */
export type Mutation =
  | { readonly kind: 'flip'; readonly at: number; readonly mask: number }
  | { readonly kind: 'set'; readonly at: number; readonly value: number }
  | { readonly kind: 'insert'; readonly at: number; readonly bytes: Uint8Array }
  | { readonly kind: 'delete'; readonly at: number; readonly length: number }
  | { readonly kind: 'truncate'; readonly at: number };

/** Bytes that make interesting lengths, counts and statuses. */
const EDGE_BYTES = [0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff];

const position = fc.nat();

export const mutation: fc.Arbitrary<Mutation> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('flip'),
      at: position,
      mask: fc.integer({ min: 1, max: 255 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('set'),
      at: position,
      value: fc.oneof(fc.constantFrom(...EDGE_BYTES), fc.integer({ min: 0, max: 255 })),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('insert'),
      at: position,
      bytes: fc.uint8Array({ minLength: 1, maxLength: 16 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('delete'),
      at: position,
      length: fc.integer({ min: 1, max: 16 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('truncate'), at: position }) },
) as fc.Arbitrary<Mutation>;

/** One to four mutations, applied in order. */
export const mutations: fc.Arbitrary<Mutation[]> = fc.array(mutation, {
  minLength: 1,
  maxLength: 4,
});

/** `bytes` with `changes` applied in order, as a new buffer. */
export function mutate(bytes: Uint8Array, changes: readonly Mutation[]): Buffer {
  let out = Buffer.from(bytes);
  for (const change of changes) {
    const at = out.length === 0 ? 0 : change.at % out.length;
    switch (change.kind) {
      case 'flip':
        if (out.length > 0) out[at] = (out[at] as number) ^ change.mask;
        break;
      case 'set':
        if (out.length > 0) out[at] = change.value;
        break;
      case 'insert':
        out = Buffer.concat([out.subarray(0, at), change.bytes, out.subarray(at)]);
        break;
      case 'delete':
        out = Buffer.concat([out.subarray(0, at), out.subarray(at + change.length)]);
        break;
      case 'truncate':
        out = out.subarray(0, at);
        break;
    }
  }
  return out;
}

/** `bytes` cut at `cuts` (taken modulo its length): the chunks a socket might deliver. */
export function chunksAt(bytes: Buffer, cuts: readonly number[]): Buffer[] {
  const points = [...new Set(cuts.map((cut) => cut % (bytes.length + 1)))].sort((a, b) => a - b);
  const chunks: Buffer[] = [];
  let from = 0;
  for (const at of [...points, bytes.length]) {
    if (at > from) chunks.push(bytes.subarray(from, at));
    from = at;
  }
  return chunks;
}
