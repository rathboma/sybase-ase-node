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
import { listCaptures, loadCapture } from '../../helpers/captures.ts';
import { open, scripted } from '../../helpers/connections.ts';
import type { FakeServer } from '../../helpers/fake-server.ts';
import { fuzzParameters, fuzzTestTimeout, mutate, mutations } from '../../helpers/fuzz.ts';
import { doneBytes } from '../../helpers/tokens.ts';

/** Cases by default. */
const RUNS = 300;

/** The most one case may take: a few milliseconds is usual. */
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
type Settled = { readonly ok: true } | { readonly ok: false; readonly error: unknown };

function settle(promise: Promise<unknown>): { readonly done: Promise<Settled>; settled: boolean } {
  const state = {
    settled: false,
    done: promise.then(
      (): Settled => ({ ok: true }),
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
  while (server.received.length < count) await tick();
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

async function run(response: Buffer[], then: Then): Promise<void> {
  // `fuzz` gets the corrupted response; anything else a DONE.
  const server = scripted((sql) => (sql === 'fuzz' ? null : [doneBytes('le')]));
  const conn: Connection = await open(server);
  try {
    const heard: (AseError | undefined)[] = [];
    conn.on('close', (error) => heard.push(error));
    const requests = [settle(conn.query('fuzz')), settle(conn.query('select 1'))];
    await received(server, 3);
    server.send(response, then === 'close');
    if (then === 'cancel' || then === 'cancel-and-close') void conn.cancel();
    // Let it play out; a request may then rightly still wait for the rest
    // of a response the corruption made longer, until the server closes.
    for (let i = 0; i < 30 && !requests.every((r) => r.settled); i++) await tick();
    let hungUp = then === 'close';
    if (then === 'cancel-and-close' || !requests.every((r) => r.settled)) {
      server.send([], true);
      hungUp = true;
    }

    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'hang'>((resolve) => {
      timer = setTimeout(resolve, CASE_LIMIT_MS, 'hang');
    });
    const outcomes = await Promise.race([Promise.all(requests.map((r) => r.done)), late]);
    clearTimeout(timer);
    if (outcomes === 'hang') throw new Error(`a request hasn't settled after ${CASE_LIMIT_MS} ms`);

    for (const outcome of outcomes) {
      if (outcome.ok) continue;
      expect(outcome.error).toBeInstanceOf(AseError);
      const { code } = outcome.error as AseError;
      expect(ALLOWED, `${code}: ${(outcome.error as Error).message}`).toContain(code);
      if (FATAL.has(code)) expect(conn.state).toBe('closed');
    }
    // Every request has settled: the connection is ready, or closed and said so once.
    expect(['ready', 'closed']).toContain(conn.state);
    expect(heard.length).toBe(conn.state === 'closed' ? 1 : 0);
    if (conn.state === 'ready' && !hungUp) {
      // Still in step: the next request gets its own answer.
      expect((await conn.query('select 1')).resultSets).toEqual([]);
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
        await run(response, then);
      },
    ),
    fuzzParameters(RUNS),
  );
});
