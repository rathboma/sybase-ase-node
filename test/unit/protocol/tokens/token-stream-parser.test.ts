import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AseError } from '../../../../src/errors.ts';
import type { ByteOrder, ByteReader } from '../../../../src/protocol/bytes/byte-reader.ts';
import type { ByteWriter } from '../../../../src/protocol/bytes/byte-writer.ts';
import { TokenCode, tokenLength } from '../../../../src/protocol/tokens/index.ts';
import {
  createParseContext,
  type ParseContext,
  type SkippedToken,
  type TokenDecoder,
  TokenStreamParser,
  withFraming,
} from '../../../../src/protocol/tokens/token-stream-parser.ts';
import { listCaptures, loadCapture } from '../../../helpers/captures.ts';
import { parseAllSplits } from '../../../helpers/chunked.ts';
import { tokenBytes as token } from '../../../helpers/tokens.ts';

// Synthetic tokens, one per length class, on real token codes. The bodies
// are made up: what's under test is finding each token's end, not the real
// layouts (those come with the decoders, M2.2 on).
type TestToken =
  | { type: 'status'; value: number }
  | { type: 'done'; status: number; tran: number; count: number }
  | { type: 'msg'; hex: string }
  | { type: 'env'; values: string[] }
  | { type: 'fmt'; count: number }
  | { type: 'row'; values: string[] };

/** A u8 length, then that many bytes of text. */
function readString(reader: ByteReader, decodeText: (bytes: Buffer) => string): string {
  return decodeText(reader.view(reader.u8()));
}

const DECODERS: ReadonlyMap<number, TokenDecoder<TestToken>> = new Map<
  number,
  TokenDecoder<TestToken>
>([
  // fixed 4
  [TokenCode.RETURNSTATUS, (r) => ({ type: 'status', value: r.i32() })],
  // fixed 8
  [TokenCode.DONE, (r) => ({ type: 'done', status: r.u16(), tran: r.u16(), count: r.u32() })],
  // u8 length: the whole body
  [TokenCode.MSG, (r) => ({ type: 'msg', hex: r.bytes(r.available()).toString('hex') })],
  // u16 length: strings up to the end of the body
  [
    TokenCode.ENVCHANGE,
    (r, ctx) => {
      const values: string[] = [];
      while (r.available() > 0) values.push(readString(r, ctx.decodeText));
      return { type: 'env', values };
    },
  ],
  // u32 length: a count, and the rest left unread for the parser to skip
  [TokenCode.ROWFMT2, (r) => ({ type: 'fmt', count: r.u16() })],
  // no length: a count, then that many strings
  [
    TokenCode.ROW,
    (r, ctx) => {
      const count = r.u8();
      const values = Array.from({ length: count }, () => readString(r, ctx.decodeText));
      return { type: 'row', values };
    },
  ],
]);

/** Writes each value as a u8 length and its utf8 bytes. */
function strings(...values: string[]): (w: ByteWriter) => ByteWriter {
  return (w) => {
    for (const value of values) {
      const bytes = Buffer.from(value, 'utf8');
      w.u8(bytes.length).bytes(bytes);
    }
    return w;
  };
}

function row(order: ByteOrder, ...values: string[]): Buffer {
  return token(order, TokenCode.ROW, (w) => strings(...values)(w.u8(values.length)));
}

function done(order: ByteOrder, status: number, tran: number, count: number): Buffer {
  return token(order, TokenCode.DONE, (w) => w.u16(status).u16(tran).u32(count));
}

interface Parsed {
  tokens: TestToken[];
  skipped: SkippedToken[];
}

function parser(
  order: ByteOrder,
  skipped: SkippedToken[] = [],
  decoders: ReadonlyMap<number, TokenDecoder<TestToken>> = DECODERS,
): TokenStreamParser<TestToken> {
  return new TokenStreamParser({
    decoders,
    context: createParseContext(order),
    onSkip: (s) => skipped.push(s),
  });
}

/** Parses `chunks` as one message: push, drain, and end the message. */
function parseMessage(
  chunks: readonly Buffer[],
  order: ByteOrder,
  decoders?: ReadonlyMap<number, TokenDecoder<TestToken>>,
): Parsed {
  const skipped: SkippedToken[] = [];
  const p = parser(order, skipped, decoders);
  const tokens: TestToken[] = [];
  for (const chunk of chunks) {
    p.push(chunk);
    for (let t = p.next(); t !== undefined; t = p.next()) tokens.push(t);
  }
  p.endMessage();
  return { tokens, skipped };
}

/** `parseMessage` over every split of `input` (test/helpers/chunked.ts). */
function parseAll(
  input: Uint8Array,
  order: ByteOrder,
  decoders?: ReadonlyMap<number, TokenDecoder<TestToken>>,
): Parsed {
  return parseAllSplits(input, (chunks) => parseMessage(chunks, order, decoders));
}

function expectAseError(fn: () => unknown, code: string, message: RegExp): AseError {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(AseError);
  expect((thrown as AseError).code).toBe(code);
  expect((thrown as AseError).message).toMatch(message);
  return thrown as AseError;
}

const ORDERS: readonly ByteOrder[] = ['le', 'be'];

describe.each(ORDERS)('TokenStreamParser (%s)', (order) => {
  it('parses a token of every length class at every split', () => {
    const input = Buffer.concat([
      token(order, TokenCode.RETURNSTATUS, (w) => w.i32(-6)),
      token(order, TokenCode.MSG, (w) => w.bytes(Buffer.from('0123', 'hex'))),
      token(order, TokenCode.ENVCHANGE, strings('master', 'tempdb', 'é')),
      token(order, TokenCode.ROWFMT2, (w) => w.u16(2)),
      row(order, 'abc', '', 'déf'),
      row(order),
      done(order, 0x10, 2, 70000),
    ]);
    expect(parseAll(input, order)).toStrictEqual({
      tokens: [
        { type: 'status', value: -6 },
        { type: 'msg', hex: '0123' },
        { type: 'env', values: ['master', 'tempdb', 'é'] },
        { type: 'fmt', count: 2 },
        { type: 'row', values: ['abc', '', 'déf'] },
        { type: 'row', values: [] },
        { type: 'done', status: 0x10, tran: 2, count: 70000 },
      ],
      skipped: [],
    });
  });

  it('skips tokens it has no decoder for, in every class that has a length', () => {
    const input = Buffer.concat([
      token(order, TokenCode.OFFSET, (w) => w.u16(1).u16(2)), // fixed 4
      token(order, 0x3c, (w) => w.zeros(8)), // fixed 8, no name
      token(order, 0xb0, (w) => w.u8(9)), // fixed 1
      token(order, 0xf4, (w) => w.u16(9)), // fixed 2
      token(order, TokenCode.COLFMTOLD, (w) => w.zeros(3)), // u8
      token(order, TokenCode.TABNAME, (w) => w.zeros(300)), // u16
      done(order, 0, 0, 0),
      token(order, TokenCode.ORDERBY2, (w) => w.zeros(2)), // u32
      token(order, TokenCode.CURDECLARE3), // u32, the exception, empty
    ]);
    expect(parseAll(input, order)).toStrictEqual({
      tokens: [{ type: 'done', status: 0, tran: 0, count: 0 }],
      skipped: [
        { code: 0x78, name: 'OFFSET', length: 4, offset: 0 },
        { code: 0x3c, name: 'TOKEN_0x3c', length: 8, offset: 5 },
        { code: 0xb0, name: 'TOKEN_0xb0', length: 1, offset: 14 },
        { code: 0xf4, name: 'TOKEN_0xf4', length: 2, offset: 16 },
        { code: 0x2a, name: 'COLFMTOLD', length: 3, offset: 19 },
        { code: 0xa4, name: 'TABNAME', length: 300, offset: 24 },
        { code: 0x22, name: 'ORDERBY2', length: 2, offset: 336 },
        { code: 0x10, name: 'CURDECLARE3', length: 0, offset: 343 },
      ],
    });
  });

  it('decodes empty bodies', () => {
    const input = Buffer.concat([token(order, TokenCode.MSG), token(order, TokenCode.ENVCHANGE)]);
    expect(parseAll(input, order).tokens).toStrictEqual([
      { type: 'msg', hex: '' },
      { type: 'env', values: [] },
    ]);
  });

  it('skips what a decoder leaves unread, going by the declared length', () => {
    const input = Buffer.concat([
      token(order, TokenCode.ROWFMT2, (w) => w.u16(3).bytes(Buffer.from('fdfdfdfd', 'hex'))),
      done(order, 1, 2, 3),
    ]);
    expect(parseAll(input, order).tokens).toStrictEqual([
      { type: 'fmt', count: 3 },
      { type: 'done', status: 1, tran: 2, count: 3 },
    ]);
  });

  it('fails a token whose content runs past its declared length', () => {
    // The second string claims 9 bytes; the body has 2 more, then a DONE follows.
    const input = Buffer.concat([
      token(order, TokenCode.ENVCHANGE, (w) => strings('ab')(w).u8(9).u16(0)),
      done(order, 0, 0, 0),
    ]);
    expectAseError(
      () => parseAll(input, order),
      'EPROTOCOL',
      /^ENVCHANGE at byte 0: its content runs past its 6-byte length$/,
    );
  });

  it('decodes a token with a length once, when all of it has arrived', () => {
    let calls = 0;
    const decoders = new Map(DECODERS).set(TokenCode.ROWFMT2, (r) => {
      calls++;
      r.skip(r.available());
      return { type: 'fmt', count: 0 };
    });
    const input = token(order, TokenCode.ROWFMT2, (w) => w.zeros(100));
    const bytewise = Array.from(input, (byte) => Buffer.from([byte]));
    expect(parseMessage(bytewise, order, decoders).tokens).toEqual([{ type: 'fmt', count: 0 }]);
    expect(calls).toBe(1);
  });

  it('rewinds a token without a length to its start until all of it has arrived', () => {
    const input = Buffer.concat([row(order, 'abc', 'defg'), done(order, 0, 0, 1)]);
    const p = parser(order);
    p.push(input.subarray(0, 7));
    expect(p.next()).toBeUndefined();
    p.push(input.subarray(7, 10));
    expect(p.next()).toBeUndefined();
    p.push(input.subarray(10));
    expect(p.next()).toEqual({ type: 'row', values: ['abc', 'defg'] });
    expect(p.next()).toEqual({ type: 'done', status: 0, tran: 0, count: 1 });
    expect(p.next()).toBeUndefined();
    p.endMessage();
  });

  it('hands decoders the session byte order', () => {
    const input = token(order, TokenCode.RETURNSTATUS, (w) => w.u32(0x01020304));
    expect(parseAll(input, order).tokens).toEqual([{ type: 'status', value: 0x01020304 }]);
    const other = order === 'le' ? 'be' : 'le';
    expect(parseAll(input, other).tokens).toEqual([{ type: 'status', value: 0x04030201 }]);
  });
});

describe('TokenStreamParser on a no-length token over many packets (#90)', () => {
  /** A ROW decoder, and its framing, that count their calls and the strings they make. */
  function counting(framed: boolean) {
    const counts = { decodes: 0, frames: 0, strings: 0 };
    const rowDecoder = DECODERS.get(TokenCode.ROW) as TokenDecoder<TestToken>;
    const decode = (r: ByteReader, ctx: ParseContext): TestToken => {
      counts.decodes++;
      return rowDecoder(r, {
        ...ctx,
        decodeText: (bytes) => {
          counts.strings++;
          return ctx.decodeText(bytes);
        },
      });
    };
    const frame = (r: ByteReader): void => {
      counts.frames++;
      for (let n = r.u8(); n > 0; n--) r.skip(r.u8());
    };
    const decoders = new Map(DECODERS);
    decoders.set(TokenCode.ROW, framed ? withFraming(decode, frame) : decode);
    return { counts, decoders };
  }

  const values = ['a', 'b', 'c', 'd'].map((c) => c.repeat(250));
  const input = Buffer.concat([row('le', ...values), done('le', 0, 0, 1)]);
  const packets = (size: number) =>
    Array.from({ length: Math.ceil(input.length / size) }, (_, i) =>
      input.subarray(i * size, (i + 1) * size),
    );

  it('walks the framing, not the decoder, until the whole token is there', () => {
    const { counts, decoders } = counting(true);
    const { tokens } = parseMessage(packets(10), 'le', decoders);
    expect(tokens).toEqual([
      { type: 'row', values },
      { type: 'done', status: 0, tran: 0, count: 1 },
    ]);
    // One try on the first packet, one decode at the end.
    expect(counts.decodes).toBe(2);
    expect(counts.strings).toBe(4);
    // A walk only once the bytes the last try lacked are there: at each value, not each packet.
    expect(counts.frames).toBeLessThanOrEqual(values.length * 2);
  });

  it('without framing, tries the decoder again only once the bytes it lacked are there', () => {
    const { counts, decoders } = counting(false);
    const { tokens } = parseMessage(packets(10), 'le', decoders);
    expect(tokens[0]).toEqual({ type: 'row', values });
    // 100 packets, but a try only at each value's length and data.
    expect(counts.decodes).toBeLessThanOrEqual(values.length * 2 + 1);
  });

  it('gives the same tokens at every split, framed or not', () => {
    for (const framed of [true, false]) {
      const { decoders } = counting(framed);
      expect(parseAll(input, 'le', decoders).tokens[0]).toEqual({ type: 'row', values });
    }
  });

  it('forgets what it waited for when the message is given up', () => {
    const { decoders } = counting(true);
    const p = parser('le', [], decoders);
    p.push(input.subarray(0, 300));
    expect(p.next()).toBeUndefined();
    p.reset();
    // A short token straight after: not held back by the big one's wait.
    p.push(done('le', 0, 0, 7));
    expect(p.next()).toEqual({ type: 'done', status: 0, tran: 0, count: 7 });
  });
});

describe('TokenStreamParser errors', () => {
  it('rejects a byte that is no token', () => {
    const input = Buffer.concat([done('le', 0, 0, 0), Buffer.from([0x05, 0, 0, 0])]);
    expectAseError(() => parseAll(input, 'le'), 'EPROTOCOL', /^0x05 at byte 9 is not a TDS token$/);
  });

  it('rejects a token without a length that it has no decoder for', () => {
    const input = Buffer.concat([done('le', 0, 0, 0), Buffer.from([TokenCode.ALTROW, 1, 2])]);
    expectAseError(
      () => parseAll(input, 'le'),
      'EPROTOCOL',
      /^ALTROW at byte 9 has no length and no decoder, so it can't be skipped$/,
    );
  });

  it('keeps failing after the first error', () => {
    const p = parser('le');
    p.push(Buffer.from([0x40]));
    const first = expectAseError(() => p.next(), 'EPROTOCOL', /not a TDS token/);
    p.push(done('le', 0, 0, 0));
    expect(() => p.next()).toThrow(first);
    expect(() => p.endMessage()).toThrow(first);
  });

  it('reset() gives up on the message: the failure and what was buffered are gone', () => {
    const skipped: SkippedToken[] = [];
    const p = parser('le', skipped);
    // A token, then bytes that are none.
    p.push(Buffer.concat([done('le', 0, 0, 1), Buffer.from([0x40, 1, 2, 3])]));
    expect(p.next()).toEqual({ type: 'done', status: 0, tran: 0, count: 1 });
    expectAseError(() => p.next(), 'EPROTOCOL', /^0x40 at byte 9 is not a TDS token$/);
    p.reset();
    // The next message parses from its first byte, offsets counted from there.
    p.push(Buffer.concat([token('le', TokenCode.TABNAME), row('le', 'a')]));
    expect(p.next()).toEqual({ type: 'row', values: ['a'] });
    expect(p.next()).toBeUndefined();
    p.endMessage();
    expect(skipped.map((t) => t.offset)).toEqual([0]);

    // Also the start of a token that was waiting for its end.
    p.push(row('le', 'abc').subarray(0, 3));
    expect(p.next()).toBeUndefined();
    p.reset();
    p.push(done('le', 1, 0, 2));
    expect(p.next()).toEqual({ type: 'done', status: 1, tran: 0, count: 2 });
    p.endMessage();
  });

  it('rejects a message that ends inside a token', () => {
    const cut = (bytes: Buffer, end: number): Buffer => bytes.subarray(0, end);
    const cases: [Buffer, RegExp][] = [
      [cut(done('le', 0, 0, 0), 5), /inside the DONE token at byte 0, after 5 of its bytes$/],
      [cut(token('le', TokenCode.ENVCHANGE, strings('ab')), 2), /ENVCHANGE token .* after 2 of/],
      [cut(row('le', 'abc'), 4), /inside the ROW token at byte 0, after 4 of its bytes$/],
    ];
    for (const [input, message] of cases) {
      expectAseError(() => parseAll(input, 'le'), 'EPROTOCOL', message);
    }
  });

  it('counts byte offsets from the start of each message', () => {
    const skipped: SkippedToken[] = [];
    const p = parser('le', skipped);
    const message = Buffer.concat([token('le', TokenCode.TABNAME), done('le', 0, 0, 0)]);
    for (let i = 0; i < 2; i++) {
      p.push(message);
      expect(p.next()).toEqual({ type: 'done', status: 0, tran: 0, count: 0 });
      expect(p.next()).toBeUndefined();
      p.endMessage();
    }
    expect(skipped.map((s) => s.offset)).toEqual([0, 0]);
    p.push(Buffer.concat([done('le', 0, 0, 0), Buffer.from([0x00])]));
    p.next();
    expectAseError(() => p.next(), 'EPROTOCOL', /^0x00 at byte 9 /);
  });

  it('wraps a decoder error, keeping an AseError code and the cause', () => {
    const charset = new AseError('ECHARSET', 'bad text');
    const bug = new TypeError('oops');
    const decoders = new Map(DECODERS)
      .set(TokenCode.MSG, () => {
        throw charset;
      })
      .set(TokenCode.ROW, () => {
        throw bug;
      });
    const msg = expectAseError(
      () => parseAll(token('le', TokenCode.MSG), 'le', decoders),
      'ECHARSET',
      /^MSG at byte 0: bad text$/,
    );
    expect(msg.cause).toBe(charset);
    const row = expectAseError(
      () => parseAll(Buffer.concat([done('le', 0, 0, 0), Buffer.from([0xd1])]), 'le', decoders),
      'EPROTOCOL',
      /^ROW at byte 9 couldn't be decoded: oops$/,
    );
    expect(row.cause).toBe(bug);
  });

  it('refuses a decoder for a code that is no token', () => {
    const make = (code: number) => () =>
      new TokenStreamParser({
        decoders: new Map([[code, () => ({ type: 'x' })]]),
        context: createParseContext(),
      });
    expect(make(0x05)).toThrow(RangeError);
    expect(make(0x100)).toThrow(RangeError);
    expect(make(TokenCode.DONE)).not.toThrow();
  });
});

// Arbitrary tokens, with their encodings and what the parser should make of them.
const tokenCases = (order: ByteOrder): fc.Arbitrary<{ bytes: Buffer; token?: TestToken }> =>
  fc.oneof(
    fc.integer({ min: -(2 ** 31), max: 2 ** 31 - 1 }).map((value) => ({
      bytes: token(order, TokenCode.RETURNSTATUS, (w) => w.i32(value)),
      token: { type: 'status', value } as const,
    })),
    fc.uint8Array({ maxLength: 255 }).map((data) => ({
      bytes: token(order, TokenCode.MSG, (w) => w.bytes(data)),
      token: { type: 'msg', hex: Buffer.from(data).toString('hex') } as const,
    })),
    fc.array(fc.string({ maxLength: 20 }), { maxLength: 5 }).map((values) => ({
      bytes: token(order, TokenCode.ENVCHANGE, strings(...values)),
      token: { type: 'env', values } as const,
    })),
    fc.array(fc.string({ maxLength: 20 }), { maxLength: 5 }).map((values) => ({
      bytes: row(order, ...values),
      token: { type: 'row', values } as const,
    })),
    fc.nat(300).map((n) => ({ bytes: token(order, TokenCode.TABNAME, (w) => w.zeros(n)) })),
  );

function chunksAt(input: Buffer, cuts: readonly number[]): Buffer[] {
  const points = [...new Set(cuts.map((c) => c % (input.length + 1)))].sort((a, b) => a - b);
  const chunks: Buffer[] = [];
  let from = 0;
  for (const at of [...points, input.length]) {
    chunks.push(Buffer.from(input.subarray(from, at)));
    from = at;
  }
  return chunks;
}

describe('TokenStreamParser properties', () => {
  it.each(ORDERS)('parses any token sequence, however chunked (%s)', (order) => {
    fc.assert(
      fc.property(
        fc.array(tokenCases(order), { maxLength: 12 }),
        fc.array(fc.nat(), { maxLength: 20 }),
        (cases, cuts) => {
          const input = Buffer.concat(cases.map((c) => c.bytes));
          const expected = cases.flatMap((c) => (c.token === undefined ? [] : [c.token]));
          expect(parseMessage(chunksAt(input, cuts), order).tokens).toEqual(expected);
        },
      ),
    );
  });

  it('never throws on a truncated message until it ends', () => {
    const parts = [
      token('le', TokenCode.ENVCHANGE, strings('master')),
      row('le', 'abc', 'def'),
      token('le', TokenCode.TABNAME, (w) => w.zeros(5)),
      done('le', 0x10, 2, 7),
    ];
    const input = Buffer.concat(parts);
    const boundaries = new Set([0]);
    let at = 0;
    for (const part of parts) {
      at += part.length;
      boundaries.add(at);
    }
    for (let end = 0; end <= input.length; end++) {
      const p = parser('le');
      p.push(input.subarray(0, end));
      while (p.next() !== undefined);
      if (boundaries.has(end)) p.endMessage();
      else expect(() => p.endMessage(), `cut at ${end}`).toThrow(/^message ended inside/);
    }
  });

  it('turns junk into tokens or EPROTOCOL, the same however chunked, and terminates', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: 200 }),
        fc.array(fc.nat(), { maxLength: 20 }),
        fc.constantFrom(...ORDERS),
        (junk, cuts, order) => {
          const outcome = (chunks: readonly Buffer[]) => {
            try {
              return parseMessage(chunks, order);
            } catch (thrown) {
              expect(thrown).toBeInstanceOf(AseError);
              expect((thrown as AseError).code).toBe('EPROTOCOL');
              return { error: (thrown as AseError).message };
            }
          };
          const bytes = Buffer.from(junk);
          expect(outcome(chunksAt(bytes, cuts))).toEqual(outcome([bytes]));
        },
      ),
      { numRuns: 2000 },
    );
  });
});

describe('TokenStreamParser over the wire captures', () => {
  /** The token byte and the length prefix, if any: what a skipped token's `length` leaves out. */
  function headerSize(code: number): number {
    const length = tokenLength(code);
    return 1 + (length?.kind === 'prefix' ? length.size : 0);
  }

  // With no decoders, every token with a length is skipped. A response
  // either walks to its end that way, or stops at the first token only a
  // format can describe (ROW, PARAMS...).
  const responses = listCaptures().flatMap((file) =>
    loadCapture(file).messages.s2c.map((_, i) => [file, i] as const),
  );

  it.each(responses)('%s response %i: walks to its end or to a row-like token', (file, i) => {
    const capture = loadCapture(file);
    const message = capture.messages.s2c[i];
    if (message === undefined) throw new Error('no such message');
    let skipped: SkippedToken[];
    try {
      skipped = parseMessage([message.payload], capture.byteOrder, new Map()).skipped;
    } catch (thrown) {
      expect((thrown as AseError).message).toMatch(
        /^(ROW|PARAMS|ALTROW|KEY) at byte \d+ has no length and no decoder/,
      );
      return;
    }
    const covered = skipped.reduce((sum, s) => sum + headerSize(s.code) + s.length, 0);
    expect(covered).toBe(message.payload.length);
    expect(skipped.filter((s) => s.name.startsWith('TOKEN_'))).toEqual([]);
  });

  // As tools/capture-dump.mjs outlines them: jTDS in little-endian, jConnect in big-endian.
  it.each([
    [
      'jtds/select1',
      [
        ['ENVCHANGE', 13],
        ['INFO', 68],
        ['ENVCHANGE', 15],
        ['INFO', 57],
        ['ENVCHANGE', 13],
        ['INFO', 61],
        ['ENVCHANGE', 7],
        ['LOGINACK', 13],
        ['CAPABILITY', 25],
      ],
      119,
    ],
    [
      'jconnect/select1',
      [
        ['ENVCHANGE', 13],
        ['EED', 77],
        ['ENVCHANGE', 15],
        ['EED', 66],
        ['ENVCHANGE', 7],
        ['LOGINACK', 13],
        ['CAPABILITY', 28],
      ],
      139,
    ],
  ] as const)('%s: the login response, token by token', (file, outline, count) => {
    const capture = loadCapture(file);
    const login = capture.messages.s2c[0];
    if (login === undefined) throw new Error('no login response');
    const decodeDone = DECODERS.get(TokenCode.DONE) as TokenDecoder<TestToken>;
    const { tokens, skipped } = parseAllSplits(login.payload, (chunks) =>
      parseMessage(chunks, capture.byteOrder, new Map([[TokenCode.DONE, decodeDone]])),
    );
    expect(skipped.map((s) => [s.name, s.length])).toEqual(outline);
    expect(tokens).toEqual([{ type: 'done', status: 0, tran: 2, count }]);
  });
});
