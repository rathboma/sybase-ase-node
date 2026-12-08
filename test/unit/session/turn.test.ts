// A streamed request's turn on its own, with a fake session: cancelled
// before its send it is never sent; in flight it is interrupted on the
// wire; pausing reads only while in flight, and an unread execution is
// cancelled rather than paused once the session abandons it (D50); the
// timeout (D51); a batch's messages one after the other.

import { describe, expect, it, vi } from 'vitest';
import { AseError } from '../../../src/errors.ts';
import type { Token } from '../../../src/protocol/tokens/decoders.ts';
import { DoneStatus } from '../../../src/protocol/tokens/done.ts';
import {
  createParseContext,
  TokenStreamParser,
} from '../../../src/protocol/tokens/token-stream-parser.ts';
import type { Row } from '../../../src/result.ts';
import { RequestTurn, type Turn, type TurnHost } from '../../../src/session/turn.ts';
import { DEFAULT_TYPE_MAPPING } from '../../../src/types/type-options.ts';
import { doneBytes, strictDecoders } from '../../helpers/tokens.ts';

/** A DONE(MORE|COUNT): an event for the execution, past a highWaterMark of 0. */
function done(): Token {
  const parser = new TokenStreamParser<Token>({
    decoders: strictDecoders(),
    context: createParseContext('le'),
  });
  parser.push(doneBytes('le', DoneStatus.MORE | DoneStatus.COUNT, 1));
  return parser.next() as Token;
}

class FakeHost implements TurnHost {
  readonly calls: string[] = [];
  inFlightTurn: Turn | undefined;
  reason: AseError | undefined;
  claimed = false;
  unreadReason(): AseError | undefined {
    return this.reason;
  }
  abandonClaimed(): boolean {
    return this.claimed;
  }
  /** Each send's response: resolved by hand. */
  readonly responses: PromiseWithResolvers<void>[] = [];
  inFlight(turn: Turn): boolean {
    return this.inFlightTurn === turn;
  }
  pauseReading(): void {
    this.calls.push('pause');
  }
  resumeReading(): void {
    this.calls.push('resume');
  }
  interrupt(_turn: Turn, reason: AseError): void {
    this.calls.push(`interrupt ${reason.code}`);
  }
  send(payload: Uint8Array, _onToken: (token: Token) => void, _types: unknown, turn: Turn) {
    this.calls.push(`send ${Buffer.from(payload).toString()}`);
    this.inFlightTurn = turn;
    const response = Promise.withResolvers<void>();
    this.responses.push(response);
    return response.promise;
  }
}

function turn(host: FakeHost, timeoutMs = 0): RequestTurn<Row> {
  return new RequestTurn<Row>(
    host,
    { rowMode: 'object', highWaterMark: 0, errors: 'throw' },
    timeoutMs,
  );
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const noToken = (): void => {};

describe('RequestTurn', () => {
  it('cancelled before its turn: never begins, and the execution fails with the reason', async () => {
    const host = new FakeHost();
    const request = turn(host);
    const cancelling = request.execution.cancel();
    await cancelling;
    expect(request.begin()).toBe(false);
    expect(request.cancelled?.code).toBe('ECANCEL');
    expect(host.calls).toEqual([]);
    await expect(request.execution.collect()).rejects.toMatchObject({ code: 'ECANCEL' });
  });

  it('cancelled in flight: interrupted on the wire, over once the session settles it', async () => {
    const host = new FakeHost();
    const request = turn(host);
    expect(request.begin()).toBe(true);
    const sending = request.send([Buffer.from('a')], noToken, DEFAULT_TYPE_MAPPING);
    let over = false;
    const cancelling = request.execution.cancel().then(() => {
      over = true;
    });
    expect(host.calls).toEqual(['send a', 'interrupt ECANCEL']);
    await tick();
    expect(over).toBe(false);
    host.responses[0]?.reject(request.cancelled);
    await expect(sending).rejects.toMatchObject({ code: 'ECANCEL' });
    request.fail(request.cancelled);
    await cancelling;
    expect(over).toBe(true);
  });

  it('a batch: each message once the one before is answered, while proceed() says so', async () => {
    const host = new FakeHost();
    const request = turn(host);
    request.begin();
    const sending = request.send(
      [Buffer.from('1'), Buffer.from('2'), Buffer.from('3')],
      noToken,
      DEFAULT_TYPE_MAPPING,
      (index) => index < 2,
    );
    expect(host.calls).toEqual(['send 1']);
    host.responses[0]?.resolve();
    await tick();
    expect(host.calls).toEqual(['send 1', 'send 2']);
    host.responses[1]?.resolve();
    await sending;
    expect(host.calls).toEqual(['send 1', 'send 2']);
  });

  it('a cancel between two messages of a batch sends no more', async () => {
    const host = new FakeHost();
    const request = turn(host);
    request.begin();
    const sending = request.send(
      [Buffer.from('1'), Buffer.from('2')],
      noToken,
      DEFAULT_TYPE_MAPPING,
    );
    host.inFlightTurn = undefined;
    void request.execution.cancel();
    host.responses[0]?.resolve();
    await expect(sending).rejects.toMatchObject({ code: 'ECANCEL' });
    expect(host.calls).toEqual(['send 1', 'interrupt ECANCEL']);
  });

  it('pauses and resumes reading only while in flight', async () => {
    const host = new FakeHost();
    const request = turn(host);
    request.begin();
    const events = request.execution[Symbol.asyncIterator]();
    // Not sent yet: nothing to pause.
    request.execution.push(done());
    expect(host.calls).toEqual([]);
    await events.next();
    void request.send([Buffer.from('q')], noToken, DEFAULT_TYPE_MAPPING);
    request.execution.push(done());
    expect(request.paused).toBe(true);
    expect(host.calls).toEqual(['send q', 'pause']);
    await events.next();
    expect(request.paused).toBe(false);
    expect(host.calls).toEqual(['send q', 'pause', 'resume']);
  });

  it('abandoned (D50): an unread execution that would pause is cancelled instead', async () => {
    const host = new FakeHost();
    host.reason = new AseError('ECLOSED', 'closing');
    const request = turn(host);
    request.begin();
    void request.send([Buffer.from('q')], noToken, DEFAULT_TYPE_MAPPING).catch(() => {});
    request.execution.push(done());
    expect(host.calls).toEqual(['send q', 'pause']);
    await tick();
    expect(host.calls).toEqual(['send q', 'pause', 'resume', 'interrupt ECLOSED']);
  });

  it('a claimed execution pauses as usual', async () => {
    const host = new FakeHost();
    host.reason = new AseError('ECLOSED', 'closing');
    const request = turn(host);
    request.begin();
    void request.execution[Symbol.asyncIterator]();
    expect(request.unread).toBe(false);
    void request.send([Buffer.from('q')], noToken, DEFAULT_TYPE_MAPPING);
    request.execution.push(done());
    await tick();
    expect(host.calls).toEqual(['send q', 'pause']);
  });

  it('with abandonClaimed, a claimed execution that would pause is cancelled too', async () => {
    const host = new FakeHost();
    host.reason = new AseError('ECLOSED', 'releasing');
    host.claimed = true;
    const request = turn(host);
    request.begin();
    void request.execution[Symbol.asyncIterator]();
    void request.send([Buffer.from('q')], noToken, DEFAULT_TYPE_MAPPING).catch(() => {});
    request.execution.push(done());
    await tick();
    expect(host.calls).toEqual(['send q', 'pause', 'resume', 'interrupt ECLOSED']);
  });

  it('times out after timeoutMs from the send: ETIMEOUT', async () => {
    vi.useFakeTimers();
    try {
      const host = new FakeHost();
      const request = turn(host, 50);
      request.begin();
      void request.send([Buffer.from('q')], noToken, DEFAULT_TYPE_MAPPING).catch(() => {});
      vi.advanceTimersByTime(49);
      expect(host.calls).toEqual(['send q']);
      vi.advanceTimersByTime(1);
      expect(host.calls).toEqual(['send q', 'interrupt ETIMEOUT']);
    } finally {
      vi.useRealTimers();
    }
  });
});
