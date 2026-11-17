// Fuzzing the session (M6.3, docs/TESTING.md §1): a connection to a
// scripted server gets a corrupted response, a real one from a capture
// with bytes flipped, set, inserted or dropped, or cut short, and then the
// server closes, or the request is cancelled, or both. Whatever arrives,
// every request settles: it resolves, or fails with an AseError that says
// what happened, never hangs and never throws anything else. A connection
// that read something it can't make sense of (EPROTOCOL) is closed and
// says so once; one that is still open is ready for the next request.
//
// FUZZ_RUNS and FUZZ_SEED run more cases (test/helpers/fuzz.ts).

import fc from 'fast-check';
import { expect, it } from 'vitest';
import type { Connection } from '../../../src/connection.ts';
import { AseError, type AseErrorCode } from '../../../src/errors.ts';
import { PacketType } from '../../../src/protocol/packet.ts';
import { PacketWriter } from '../../../src/protocol/packet-writer.ts';
import { DoneStatus } from '../../../src/protocol/tokens/done.ts';
import type { QueryResult, Row } from '../../../src/result.ts';
import { listCaptures, loadCapture } from '../../helpers/captures.ts';
import { open, scripted } from '../../helpers/connections.ts';
import type { FakeServer } from '../../helpers/fake-server.ts';
import { fuzzParameters, fuzzTestTimeout, mutate, mutations } from '../../helpers/fuzz.ts';
import { doneBytes, type ResultColumn, rowBytes, rowFmt2Bytes } from '../../helpers/tokens.ts';

/** Cases by default. */
const RUNS = 300;

/**
 * The most one case may take, connecting included: a few milliseconds is
 * usual. It catches a request that never settles; a synchronous loop
 * would block it too, but the parser's are protocol.test.ts's to find.
 */
const CASE_LIMIT_MS = 5000;

/** The packet size the scripted login negotiates. */
const PACKET_SIZE = 2048;

/**
 * Every response after the login in the little-endian captures (the
 * scripted session's byte order), as payloads: results, errors, procedure
 * outputs, cancel acknowledgements.
 */
const RESPONSES: readonly Buffer[] = listCaptures().flatMap((file) => {
  const capture = loadCapture(file);
  if (capture.byteOrder !== 'le') return [];
  return capture.messages.s2c.slice(1).map((message) => message.payload);
});

/** What happens after the corrupted response is sent. */
type Then = 'close' | 'wait' | 'cancel' | 'cancel-and-close';

/** How a request settled. */
type Settled =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: unknown };

function settle(promise: Promise<unknown>): { readonly done: Promise<Settled>; settled: boolean } {
  const state = {
    settled: false,
    done: promise.then(
      (value: unknown): Settled => ({ ok: true, value }),
      (error: unknown): Settled => ({ ok: false, error }),
    ),
  };
  void state.done.then(() => {
    state.settled = true;
  });
  return state;
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function received(server: FakeServer, count: number): Promise<void> {
  for (let i = 0; server.received.length < count; i++) {
    if (i === 10_000) throw new Error(`the server never got message ${count}`);
    await tick();
  }
}

/** `promise`, or a failure once `ms` have passed: a request that never settles. */
async function within<T>(ms: number, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the case hasn't ended after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What a request may fail with here: a cancel, a server error, or why the connection closed. */
const ALLOWED: ReadonlySet<AseErrorCode> = new Set<AseErrorCode>([
  'ESERVER',
  'EPROTOCOL',
  'ECLOSED',
  'ECHARSET',
  'ECANCEL',
]);

/** What closes the connection: it may not stay open after one of these. */
const FATAL: ReadonlySet<AseErrorCode> = new Set<AseErrorCode>(['EPROTOCOL', 'ECHARSET']);

/** What the request in flight fails with when the server closes between messages. */
const CLEAN_CLOSE = 'the server closed the connection';

/** Answers `select <n>` with one row, n; anything else but `fuzz` with a DONE. */
function answer(sql: string): Buffer[] | null {
  if (sql === 'fuzz') return null;
  const n = /^select (\d+)$/.exec(sql)?.[1];
  if (n === undefined) return [doneBytes('le')];
  return [
    rowFmt2Bytes('le', A),
    rowBytes('le', A, [Number(n)]),
    doneBytes('le', DoneStatus.COUNT, 1),
  ];
}
const A: ResultColumn[] = [{ name: 'a', type: 'int' }];

async function run(response: Buffer[], then: Then): Promise<void> {
  const server = scripted(answer);
  const conn: Connection = await open(server);
  try {
    const heard: (AseError | undefined)[] = [];
    conn.on('close', (error) => heard.push(error));
    const [fuzz, next] = [settle(conn.query('fuzz')), settle(conn.query('select 1'))];
    const requests = [fuzz, next];
    await received(server, 3);
    server.send(response, then === 'close');
    if (then === 'cancel' || then === 'cancel-and-close') void conn.cancel();
    // Let it play out: the answers, a cancel's acknowledgement and probes.
    for (let i = 0; i < 100 && !requests.every((r) => r.settled); i++) await tick();
    let hungUp = then === 'close';
    if (then === 'cancel-and-close' || !requests.every((r) => r.settled)) {
      // A request may rightly still wait, for the rest of a packet or a
      // message the corruption cut short, until the server closes.
      server.send([], true);
      hungUp = true;
    }
    const [fuzzed, after] = await Promise.all([fuzz.done, next.done]);

    for (const outcome of [fuzzed, after]) {
      if (outcome.ok) continue;
      expect(outcome.error).toBeInstanceOf(AseError);
      const { code } = outcome.error as AseError;
      expect(ALLOWED, `${code}: ${(outcome.error as Error).message}`).toContain(code);
      if (FATAL.has(code)) expect(conn.state).toBe('closed');
    }
    // Waiting when the server closed between messages: the response had
    // ended, yet the session didn't see it. Unless nothing was sent at all.
    if (!fuzzed.ok && (fuzzed.error as Error).message === CLEAN_CLOSE) {
      expect(
        response.reduce((n, b) => n + b.length, 0),
        'still waiting on a whole response',
      ).toBe(0);
    }
    // In step: the request after it got its own answer.
    if (after.ok) expect((after.value as QueryResult<Row>).rows).toEqual([{ a: 1 }]);
    // Every request has settled: the connection is ready, or closed and said so once.
    expect(['ready', 'closed']).toContain(conn.state);
    expect(heard.length).toBe(conn.state === 'closed' ? 1 : 0);
    if (conn.state === 'ready' && !hungUp) {
      expect((await conn.query('select 7')).rows).toEqual([{ a: 7 }]);
    }
  } finally {
    conn.destroy();
  }
}

it('a corrupted response: every request settles, with what happened', {
  timeout: fuzzTestTimeout(60_000),
}, async () => {
  const writer = new PacketWriter(PACKET_SIZE);
  const frame = (payload: Buffer): Buffer[] => writer.encode(PacketType.RESPONSE, payload);
  await fc.assert(
    fc.asyncProperty(
      fc.nat(RESPONSES.length - 1),
      fc.boolean(),
      mutations,
      fc.constantFrom<Then>('close', 'wait', 'cancel', 'cancel-and-close'),
      async (index, wire, changes, then) => {
        const payload = RESPONSES[index] as Buffer;
        // The framing corrupted too, or the tokens only.
        const response = wire
          ? [mutate(Buffer.concat(frame(payload)), changes)]
          : frame(mutate(payload, changes));
        await within(CASE_LIMIT_MS, run(response, then));
      },
    ),
    fuzzParameters(RUNS),
  );
});
