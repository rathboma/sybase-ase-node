// Fuzzing the receive path (docs/TESTING.md §1, M6.3): every wire capture,
// corrupted (bytes flipped or set, junk inserted, bytes dropped, the end
// cut off), fed through PacketReader and TokenStreamParser with the
// driver's own decoders, as the session feeds them. Whatever the bytes, the
// outcome is tokens, a wait for more, or EPROTOCOL: never another error,
// never a loop that doesn't end. And it is the same however the bytes are
// chunked, so no decoder depends on where a packet or a read ended.
//
// Two ways in: corrupting the byte stream as received, framing and all
// (most cases then end at a packet header), and corrupting one message's
// payload and framing it again, so the corruption reaches the tokens.
//
// Each case has a time limit that stops a synchronous infinite loop too
// (withinTime). FUZZ_RUNS and FUZZ_SEED run more cases (test/helpers/fuzz.ts).

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AseError } from '../../../src/errors.ts';
import type { ByteOrder } from '../../../src/protocol/bytes/byte-reader.ts';
import { PacketReader } from '../../../src/protocol/packet-reader.ts';
import { PacketWriter } from '../../../src/protocol/packet-writer.ts';
import { TOKEN_DECODERS, type Token } from '../../../src/protocol/tokens/decoders.ts';
import {
  createParseContext,
  TokenStreamParser,
} from '../../../src/protocol/tokens/token-stream-parser.ts';
import type { TypeMapping } from '../../../src/types/type-options.ts';
import { listCaptures, loadCapture } from '../../helpers/captures.ts';
import {
  chunksAt,
  fuzzParameters,
  fuzzTestTimeout,
  mutate,
  mutations,
  withinTime,
} from '../../helpers/fuzz.ts';

/** Cases per capture and way in, by default: about 5 000 in all. */
const RUNS = 50;

/** The most one case may take: a few milliseconds is usual. */
const CASE_LIMIT_MS = 5000;

interface Outcome {
  readonly tokens: readonly Token[];
  /** Why the parsing stopped: an EPROTOCOL error's message. */
  readonly error?: string;
}

/**
 * The tokens `chunks` decode to, as the session reads them (PacketReader,
 * then TokenStreamParser over each packet's payload, ending each message
 * at EOM), up to the end of the stream or the EPROTOCOL that stops them.
 * Anything else thrown fails the case.
 */
function receive(chunks: readonly Buffer[], order: ByteOrder, types: TypeMapping): Outcome {
  const packets = new PacketReader();
  const parser = new TokenStreamParser<Token>({
    decoders: TOKEN_DECODERS,
    context: createParseContext(order, types),
  });
  const tokens: Token[] = [];
  try {
    for (const chunk of chunks) {
      packets.push(chunk);
      for (let packet = packets.next(); packet !== undefined; packet = packets.next()) {
        parser.push(packet.payload);
        for (let token = parser.next(); token !== undefined; token = parser.next()) {
          tokens.push(token);
        }
        if (packet.eom) parser.endMessage();
      }
    }
    packets.end();
    return { tokens };
  } catch (error) {
    if (error instanceof AseError && error.code === 'EPROTOCOL') {
      return { tokens, error: error.message };
    }
    throw error;
  }
}

/** The outcome of the whole stream at once, which `cuts` mustn't change. */
function check(
  stream: Buffer,
  cuts: readonly number[],
  order: ByteOrder,
  types: TypeMapping,
): void {
  const whole = withinTime(CASE_LIMIT_MS, () => receive([stream], order, types));
  const chunked = withinTime(CASE_LIMIT_MS, () => receive(chunksAt(stream, cuts), order, types));
  expect(chunked).toEqual(whole);
}

const typeMapping: fc.Arbitrary<TypeMapping> = fc.record({
  bigint: fc.constantFrom('bigint', 'string', 'number'),
  decimal: fc.constantFrom('string', 'number'),
  dateTime: fc.constantFrom('string', 'date'),
  timeZone: fc.constantFrom('utc', 'local'),
});

const cuts = fc.array(fc.nat(), { maxLength: 12 });

describe.each(listCaptures())('%s, corrupted', (file) => {
  const capture = loadCapture(file);
  const order = capture.byteOrder;
  const received = capture.packets.filter((p) => p.dir === 's2c');
  const wire = Buffer.concat(received.map((p) => p.bytes));
  const responses = capture.messages.s2c;

  it('as received: tokens, a wait or EPROTOCOL, however chunked', {
    timeout: fuzzTestTimeout(30_000),
  }, () => {
    // The capture as it is first: a corruption must be what fails a case.
    expect(receive([wire], order, createParseContext(order).types).error).toBeUndefined();
    fc.assert(
      fc.property(mutations, cuts, typeMapping, (changes, at, types) => {
        check(mutate(wire, changes), at, order, types);
      }),
      fuzzParameters(RUNS),
    );
  });

  it('one message’s tokens: tokens, a wait or EPROTOCOL, however chunked', {
    timeout: fuzzTestTimeout(30_000),
  }, () => {
    fc.assert(
      fc.property(
        fc.nat(responses.length - 1),
        mutations,
        fc.constantFrom(512, 2048, 4096),
        cuts,
        typeMapping,
        (index, changes, packetSize, at, types) => {
          const writer = new PacketWriter(packetSize);
          const packets = responses.flatMap((message, i) =>
            writer.encode(
              message.type,
              i === index ? mutate(message.payload, changes) : message.payload,
            ),
          );
          check(Buffer.concat(packets), at, order, types);
        },
      ),
      fuzzParameters(RUNS),
    );
  });
});
