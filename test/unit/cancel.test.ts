// Cancelling a request (M6.2, docs/protocol/03 §8, 01 §10) against a
// scripted server and the cancel captures: the attention, the response
// dropped up to its acknowledgement, the probes that put the connection
// back in step, the timeouts, AbortSignal, conn.cancel() and ping().

import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { Connection } from '../../src/connection.ts';
import type { DebugEvent } from '../../src/diagnostics.ts';
import { AseError } from '../../src/errors.ts';
import { PacketStatus, PacketType, writeHeader } from '../../src/protocol/packet.ts';
import { DoneStatus } from '../../src/protocol/tokens/done.ts';
import { EnvChangeType } from '../../src/protocol/tokens/envchange.ts';
import { type Capture, loadCapture } from '../helpers/captures.ts';
import {
  isAttention,
  open,
  openWith,
  rejection,
  replay,
  type ScriptedLogin,
  scripted,
  sent,
  sqlOf,
  syncAnswer,
} from '../helpers/connections.ts';
import { FakeServer } from '../helpers/fake-server.ts';
import {
  doneBytes,
  eedBytes,
  envChangeBytes,
  type ResultColumn,
  returnStatusBytes,
  rowBytes,
  rowFmt2Bytes,
} from '../helpers/tokens.ts';

const { MORE, COUNT, ATTN, INXACT } = DoneStatus;
const A: ResultColumn[] = [{ name: 'a', type: 'int' }];
const WAIT = "waitfor delay '00:01:00'";

/** `select a`, `rows` rows (1, 2, ...), then DONE(COUNT) with `status`. */
function select(rows: number, status = 0): Buffer[] {
  return [
    rowFmt2Bytes('le', A),
    ...Array.from({ length: rows }, (_, i) => rowBytes('le', A, [i + 1])),
    doneBytes('le', status | COUNT, rows),
  ];
}

/**
 * Says nothing to a `waitfor` (until it is cancelled), answers
 * `select <n>` with n rows and anything else with a DONE.
 */
function server(options: ScriptedLogin = {}): FakeServer {
  return scripted((sql) => {
    if (sql.startsWith('waitfor') || sql.includes('waitfor')) return null;
    const match = /^select (\d+)$/.exec(sql);
    return match === null ? [doneBytes('le')] : select(Number(match[1]));
  }, options);
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Until the client's `n`th message after the setup batch has reached the server. */
async function untilSent(fake: FakeServer, n = 1): Promise<void> {
  for (let i = 0; i < 100 && fake.received.length < 2 + n; i++) await tick();
  expect(fake.received.length).toBeGreaterThanOrEqual(2 + n);
}

/** The connection answers the next request with its own response. */
async function expectInStep(conn: Connection): Promise<void> {
  expect((await conn.query('select 2')).rows).toEqual([{ a: 1 }, { a: 2 }]);
  expect(conn.state).toBe('ready');
}

describe('cancelling a request in flight', () => {
  it('sends an attention, drops the response up to its acknowledgement, then a probe', async () => {
    const fake = server();
    const events: DebugEvent[] = [];
    const conn = await openWith(fake, { debug: (event) => events.push(event) });
    events.length = 0;
    const execution = conn.execute(WAIT);
    const collected = execution.collect();
    await untilSent(fake);
    expect(conn.state).toBe('busy');
    const cancelled = execution.cancel();
    expect(conn.state).toBe('cancelling');
    await cancelled;
    expect(conn.state).toBe('ready');
    const error = await rejection(collected);
    expect(error).toBeInstanceOf(AseError);
    expect(error).toMatchObject({ code: 'ECANCEL', message: 'the request was cancelled' });
    // The attention after the request, then one probe (03 §8.4).
    expect(sent(fake)).toEqual([WAIT, 'ATTN', 'SYNC 1']);
    // Header only: type 6, status ATTN|EOM, length 8 (01 §10).
    const packets = events.flatMap((e) =>
      e.kind === 'packet' && e.dir === 'c2s' ? [e.bytes] : [],
    );
    expect(packets[1]?.toString('hex')).toBe('0605000800000000');
    const states = events.flatMap((e) => (e.kind === 'state' ? [e.to] : []));
    expect(states).toEqual(['busy', 'cancelling', 'busy', 'ready']);
    await expectInStep(conn);
    await conn.close();
  });

  it('the race: a response that completed before the attention arrived, then the acknowledgement', async () => {
    // What ASE sends then (03 §8.3): the whole response, and a message with DONE(ATTN).
    const fake = server({ attention: () => [select(3), [doneBytes('le', ATTN)]] });
    const conn = await open(fake);
    const execution = conn.execute(WAIT);
    const collected = execution.collect();
    await untilSent(fake);
    await execution.cancel();
    expect(await rejection(collected)).toMatchObject({ code: 'ECANCEL' });
    expect(sent(fake)).toEqual([WAIT, 'ATTN', 'SYNC 1']);
    await expectInStep(conn);
    await conn.close();
  });

  it('a cut response: rows, then DONE(ATTN) in the same message', async () => {
    const cut = [rowFmt2Bytes('le', A), rowBytes('le', A, [1]), doneBytes('le', ATTN | COUNT, 1)];
    const fake = server({ attention: () => [cut] });
    const conn = await open(fake);
    const rows: unknown[] = [];
    const error = await rejection(
      (async () => {
        const execution = conn.execute(WAIT);
        setTimeout(() => void execution.cancel(), 5);
        for await (const row of execution.rows()) rows.push(row);
      })(),
    );
    expect(error).toMatchObject({ code: 'ECANCEL' });
    // What came after the cancel is dropped, whatever it was.
    expect(rows).toEqual([]);
    await expectInStep(conn);
    await conn.close();
  });

  it('ASE 15.7: a DONE nobody asked for after the acknowledgement is not the next response', async () => {
    const fake = server({ attention: () => [[doneBytes('le', ATTN)], [doneBytes('le')]] });
    const conn = await open(fake);
    const collected = conn.execute(WAIT).collect();
    await untilSent(fake);
    await conn.cancel();
    expect(await rejection(collected)).toMatchObject({ code: 'ECANCEL' });
    // The stray DONE answers no probe, so a second one goes out; both are answered.
    expect(sent(fake)).toEqual([WAIT, 'ATTN', 'SYNC 1', 'SYNC 2']);
    await expectInStep(conn);
    await conn.close();
  });

  it('a probe the server throws away, answered with a bare DONE, is sent again', async () => {
    const fake = server({
      probe: (n, sql) => (n === 0 ? [[doneBytes('le')]] : [syncAnswer(sql)]),
    });
    const conn = await open(fake);
    const collected = conn.execute(WAIT).collect();
    await untilSent(fake);
    await conn.cancel();
    expect(await rejection(collected)).toMatchObject({ code: 'ECANCEL' });
    expect(sent(fake)).toEqual([WAIT, 'ATTN', 'SYNC 1', 'SYNC 2']);
    await expectInStep(conn);
    await conn.close();
  });

  it('both: a stray DONE, then a probe thrown away; the third is answered', async () => {
    const fake = server({
      attention: () => [[doneBytes('le', ATTN)], [doneBytes('le')]],
      probe: (n, sql) => (n === 0 ? [[doneBytes('le')]] : [syncAnswer(sql)]),
    });
    const conn = await open(fake);
    const outcome = rejection(conn.query(WAIT));
    await untilSent(fake);
    await conn.cancel();
    expect(await outcome).toMatchObject({ code: 'ECANCEL' });
    expect(sent(fake)).toEqual([WAIT, 'ATTN', 'SYNC 1', 'SYNC 2', 'SYNC 3']);
    await expectInStep(conn);
    // The next cancel's probes carry on from there: an answer never names two.
    const again = rejection(conn.query(WAIT));
    await untilSent(fake, 7);
    await conn.cancel();
    expect(await again).toMatchObject({ code: 'ECANCEL' });
    expect(sent(fake).slice(-3)).toEqual(['ATTN', 'SYNC 4', 'SYNC 5']);
    await conn.close();
  });

  it('a server that answers no probe: EPROTOCOL, and the connection is closed', async () => {
    const fake = server({ probe: () => [[doneBytes('le')]] });
    const conn = await open(fake);
    const closed = new Promise<AseError | undefined>((resolve) => conn.once('close', resolve));
    const collected = conn.execute(WAIT).collect();
    await untilSent(fake);
    await conn.cancel();
    const error = await rejection(collected);
    expect(error).toMatchObject({ code: 'EPROTOCOL' });
    expect(error.message).toMatch(/answered none of the 6 requests sent to resynchronise/);
    expect(sent(fake)).toEqual([WAIT, 'ATTN', ...[1, 2, 3, 4, 5, 6].map((n) => `SYNC ${n}`)]);
    expect(await closed).toBe(error);
    expect(conn.state).toBe('closed');
  });

  it("the spec's acknowledgement: a packet with ATTNACK in its header (01 §10)", async () => {
    const fake = server({ attention: () => [] });
    const conn = await open(fake);
    const collected = conn.execute(WAIT).collect();
    await untilSent(fake);
    const cancelled = conn.cancel();
    await untilSent(fake, 2);
    const ack = Buffer.alloc(8);
    writeHeader(ack, 0, {
      type: PacketType.NORMAL,
      status: PacketStatus.ATTNACK | PacketStatus.EOM,
      length: 8,
    });
    fake.send([ack]);
    await cancelled;
    expect(await rejection(collected)).toMatchObject({ code: 'ECANCEL' });
    await expectInStep(conn);
    await conn.close();
  });

  it('keeps what the request did before the cancel: the database, an open transaction', async () => {
    const fake = server({
      attention: () => [
        [
          envChangeBytes('le', EnvChangeType.DATABASE, 'tempdb', 'master'),
          doneBytes('le', MORE | INXACT),
          doneBytes('le', ATTN | INXACT),
        ],
      ],
      probe: (_, sql) => [syncAnswer(sql, 'le', INXACT)],
    });
    const conn = await open(fake);
    expect([conn.database, conn.inTransaction]).toEqual(['master', false]);
    const queried = conn.query(`use tempdb begin tran ${WAIT}`);
    await untilSent(fake);
    await conn.cancel();
    expect(await rejection(queried)).toMatchObject({ code: 'ECANCEL' });
    expect([conn.database, conn.inTransaction]).toEqual(['tempdb', true]);
    await conn.close();
  });

  it('follows set char_convert in a request that was cancelled', async () => {
    const fake = scripted((sql) => {
      if (sql.includes('waitfor')) return null;
      // NULL, which prints as NULs (LIVE): no conversion, the server's own charset.
      return [
        eedBytes('le', { number: 0, severity: 10, message: 'sybase_ase_node_csname:\0\0\0' }),
        doneBytes('le'),
      ];
    });
    const conn = await open(fake);
    expect(conn.charset).toBe('utf8');
    const queried = conn.query(`set char_convert off ${WAIT}`);
    await untilSent(fake);
    await conn.cancel();
    expect(await rejection(queried)).toMatchObject({ code: 'ECANCEL' });
    expect(sent(fake).at(-1)).toBe("print 'sybase_ase_node_csname:%1!', @@client_csname");
    expect(conn.charset).toBe('iso_1');
    await conn.close();
  });

  it('a DONE with ATTN that no cancel asked for: EPROTOCOL, never taken for a response', async () => {
    const conn = await open(scripted(() => [doneBytes('le', ATTN)]));
    const error = await rejection(conn.query('select 1'));
    expect(error).toMatchObject({ code: 'EPROTOCOL' });
    expect(error.message).toMatch(/acknowledged a cancel/);
    expect(conn.state).toBe('closed');
  });

  it('a second cancel() sends nothing more, and resolves with the first', async () => {
    const fake = server();
    const conn = await open(fake);
    const execution = conn.execute(WAIT);
    const collected = execution.collect();
    await untilSent(fake);
    await Promise.all([execution.cancel(), conn.cancel(), execution.cancel()]);
    expect(await rejection(collected)).toMatchObject({ code: 'ECANCEL' });
    expect(sent(fake)).toEqual([WAIT, 'ATTN', 'SYNC 1']);
    await conn.close();
  });

  it('close() waits for the cancel, then logs out', async () => {
    const fake = server();
    const conn = await open(fake);
    const outcome = rejection(conn.execute(WAIT).collect());
    await untilSent(fake);
    void conn.cancel();
    await conn.close();
    expect(await outcome).toMatchObject({ code: 'ECANCEL' });
    expect(sent(fake)).toEqual([WAIT, 'ATTN', 'SYNC 1', 'LOGOUT']);
  });
});

describe('a cancelled response that does not parse to its end (03 §8.1)', () => {
  // What ASE sends when the attention lands in a text value it was
  // converting: rows, then bytes that are no tokens, and the DONE(ATTN) as
  // the very last bytes of the message all the same.
  const rows = [rowFmt2Bytes('le', A), rowBytes('le', A, [1])];

  it.each([
    ['bytes that are no token', Buffer.alloc(40)],
    // 0x61 is ROWFMT2: a 4-byte length of 2 GB, which never arrives.
    [
      'a token that never ends, over several packets',
      Buffer.concat([Buffer.from('61ffffff7f', 'hex'), Buffer.alloc(5000, 'abcdefghij')]),
    ],
    // A DONE with ATTN in the middle of it: only the one at the end counts.
    ['a DONE with ATTN among them', Buffer.concat([doneBytes('le', ATTN), Buffer.alloc(30)])],
    // Short enough that the message's last packet holds less than a DONE.
    ['a message whose last packet is a few bytes', Buffer.alloc(2040 - 37 + 5)],
  ])('%s, then DONE(ATTN): the cancel ends as any other', async (_, garbage) => {
    const fake = server({
      attention: () => [[...rows, garbage, doneBytes('le', ATTN | INXACT, 7)]],
      probe: (__, sql) => [syncAnswer(sql, 'le', INXACT)],
    });
    const conn = await open(fake);
    const queried = rejection(conn.query(WAIT));
    await untilSent(fake);
    await conn.cancel();
    expect(await queried).toMatchObject({ code: 'ECANCEL' });
    expect(sent(fake)).toEqual([WAIT, 'ATTN', 'SYNC 1']);
    // From the acknowledgement, though nothing before it could be read.
    expect(conn.inTransaction).toBe(true);
    await expectInStep(conn);
    await conn.close();
  });

  it('without a DONE(ATTN) at its end it is a protocol error, as it would be uncancelled', async () => {
    const fake = server({ attention: () => [[...rows, Buffer.alloc(40), doneBytes('le')]] });
    const conn = await open(fake);
    const queried = rejection(conn.query(WAIT));
    await untilSent(fake);
    await conn.cancel();
    const error = await queried;
    expect(error).toMatchObject({ code: 'EPROTOCOL' });
    expect(error.message).toMatch(/0x00 at byte \d+ is not a TDS token/);
    expect(conn.state).toBe('closed');
  });

  it("only the response being dropped may be unreadable: a probe's answer must parse", async () => {
    const fake = server({ probe: () => [[Buffer.alloc(20), doneBytes('le', ATTN)]] });
    const conn = await open(fake);
    const queried = rejection(conn.query(WAIT));
    await untilSent(fake);
    await conn.cancel();
    expect(await queried).toMatchObject({ code: 'EPROTOCOL' });
    expect(conn.state).toBe('closed');
  });

  it('a response that is not being cancelled must parse too', async () => {
    const conn = await open(scripted(() => [Buffer.alloc(20), doneBytes('le', ATTN)]));
    expect(await rejection(conn.query('select 1'))).toMatchObject({ code: 'EPROTOCOL' });
    expect(conn.state).toBe('closed');
  });
});

describe('a cancel that costs the transaction (03 §8.3)', () => {
  /** A server in a transaction, which acknowledges an attention with `tranState` and `status`. */
  function inTransaction(tranState: number, status: number): FakeServer {
    return scripted((sql) => (sql.includes('waitfor') ? null : [doneBytes('le', INXACT)]), {
      attention: () => [[doneBytes('le', ATTN | status, 0, { tranState })]],
      probe: (_, sql) => [syncAnswer(sql, 'le', status)],
    });
  }

  it('says so on the error when the server rolled the transaction back', async () => {
    // What ASE answers when the attention stops an update: no INXACT, transaction state 3.
    const fake = inTransaction(3, 0);
    const conn = await open(fake);
    await conn.query('begin tran');
    expect(conn.inTransaction).toBe(true);
    const controller = new AbortController();
    const queried = rejection(
      conn.query(`update t ${WAIT}`, undefined, { signal: controller.signal }),
    );
    await untilSent(fake, 2);
    const reason = new Error('stop');
    controller.abort(reason);
    const error = await queried;
    expect(error).toBeInstanceOf(AseError);
    expect(error).toMatchObject({
      code: 'ECANCEL',
      message: 'the request was aborted; the transaction that was open has been rolled back',
    });
    expect(error.cause).toBe(reason);
    expect(conn.inTransaction).toBe(false);
    await conn.close();
  });

  it('a timeout says it too', async () => {
    const fake = inTransaction(3, 0);
    const conn = await open(fake);
    await conn.query('begin tran');
    const error = await rejection(conn.query(`update t ${WAIT}`, undefined, { timeoutMs: 20 }));
    expect(error).toMatchObject({
      code: 'ETIMEOUT',
      message:
        'the request took over 20 ms and was cancelled; the transaction that was open has been rolled back',
    });
    await conn.close();
  });

  it('says nothing of it when the transaction is still open, or was not open before', async () => {
    const open1 = inTransaction(1, INXACT);
    const kept = await open(open1);
    await kept.query('begin tran');
    const queried = rejection(kept.query(WAIT));
    await untilSent(open1, 2);
    await kept.cancel();
    expect((await queried).message).toBe('the request was cancelled');
    expect(kept.inTransaction).toBe(true);
    await kept.close();

    // No transaction before the request: one the batch itself began and lost is its own affair.
    const none = server({ attention: () => [[doneBytes('le', ATTN, 0, { tranState: 3 })]] });
    const conn = await open(none);
    const cancelled = rejection(conn.query(WAIT));
    await untilSent(none);
    await conn.cancel();
    expect((await cancelled).message).toBe('the request was cancelled');
    await conn.close();
  });

  it('a transaction the batch committed before it was cancelled was not rolled back', async () => {
    // Transaction state 2: completed.
    const fake = inTransaction(2, 0);
    const conn = await open(fake);
    await conn.query('begin tran');
    const queried = rejection(conn.query(`commit ${WAIT}`));
    await untilSent(fake, 2);
    await conn.cancel();
    expect((await queried).message).toBe('the request was cancelled');
    expect(conn.inTransaction).toBe(false);
    await conn.close();
  });
});

describe('cancelling from the debug hook', () => {
  it('as the request takes its turn: it is not sent after all', async () => {
    const fake = server();
    let conn: Connection | undefined;
    let armed = false;
    conn = await openWith(fake, {
      debug: (event) => {
        if (armed && event.kind === 'state' && event.to === 'busy') {
          armed = false;
          void conn?.cancel();
        }
      },
    });
    armed = true;
    expect(await rejection(conn.query(WAIT, undefined, { timeoutMs: 50 }))).toMatchObject({
      code: 'ECANCEL',
    });
    expect(sent(fake)).toEqual([]);
    await expectInStep(conn);
    await conn.close();
  });

  it('on a packet of a request of several: the attention follows the whole request', async () => {
    const fake = server();
    let conn: Connection | undefined;
    let armed = false;
    conn = await openWith(fake, {
      debug: (event) => {
        // The first packet of the request, which has no EOM.
        if (armed && event.kind === 'packet' && event.dir === 'c2s' && event.bytes[1] === 0) {
          armed = false;
          void conn?.cancel();
        }
      },
    });
    armed = true;
    const sql = `${WAIT} /* ${'x'.repeat(5000)} */`;
    expect(await rejection(conn.query(sql))).toMatchObject({ code: 'ECANCEL' });
    expect(sent(fake)).toEqual([sql, 'ATTN', 'SYNC 1']);
    // Three packets of 2048 bytes at most, then the attention's eight.
    expect(fake.received[2]?.packetLengths).toEqual([2048, 2048, 965]);
    expect(fake.received[3]?.packetLengths).toEqual([8]);
    await expectInStep(conn);
    await conn.close();
  });

  it('on a token of the response: what follows is dropped, and the cancel goes its way', async () => {
    const fake = scripted((sql) => (sql === 'select 3' ? null : select(2)), {
      attention: () => [[doneBytes('le', ATTN)]],
    });
    let conn: Connection | undefined;
    let armed = false;
    conn = await openWith(fake, {
      debug: (event) => {
        if (armed && event.kind === 'token' && event.token.type === 'ROW') {
          armed = false;
          void conn?.cancel();
        }
      },
    });
    armed = true;
    const queried = rejection(conn.query('select 3'));
    await untilSent(fake);
    // Its rows, without the end of the response.
    fake.send(
      serverPackets([rowFmt2Bytes('le', A), rowBytes('le', A, [1]), rowBytes('le', A, [2])], 0),
    );
    expect(await queried).toMatchObject({ code: 'ECANCEL' });
    expect(sent(fake)).toEqual(['select 3', 'ATTN', 'SYNC 1']);
    await expectInStep(conn);
    await conn.close();
  });

  it('as the connection closes: nothing to cancel, and nothing thrown', async () => {
    const fake = server();
    let conn: Connection | undefined;
    const cancels: Promise<void>[] = [];
    conn = await openWith(fake, {
      debug: (event) => {
        if (event.kind === 'state' && event.to === 'closed' && conn !== undefined) {
          cancels.push(conn.cancel());
        }
      },
    });
    const queried = rejection(conn.query(WAIT));
    await untilSent(fake);
    fake.send([], true);
    expect(await queried).toMatchObject({ code: 'ECLOSED' });
    expect(cancels).toHaveLength(1);
    await Promise.all(cancels);
    expect(sent(fake)).toEqual([WAIT]);
  });
});

describe('leaving a streaming loop', () => {
  it('break cancels on the wire; the next request waits for the acknowledgement', async () => {
    const fake = scripted((sql) => (sql === 'select 3000' ? select(3000) : select(1)));
    const conn = await open(fake);
    let seen = 0;
    for await (const _ of conn.execute('select 3000', undefined, { highWaterMark: 5 }).rows()) {
      if (++seen === 2) break;
    }
    // The loop is over at once, the cancel still under way.
    expect(conn.state).toBe('cancelling');
    expect((await conn.query('select 1')).rows).toEqual([{ a: 1 }]);
    expect(sent(fake)).toEqual(['select 3000', 'ATTN', 'SYNC 1', 'select 1']);
    await conn.close();
  });

  it('a response already read to its end is not cancelled on the wire', async () => {
    const fake = server();
    const conn = await open(fake);
    const execution = conn.execute('select 5');
    await untilSent(fake);
    await tick();
    await tick();
    expect(conn.state).toBe('ready');
    for await (const _ of execution.rows()) break;
    await execution.cancel();
    await expectInStep(conn);
    // An attention with nothing to cancel would be acknowledged all the same (03 §8.3).
    expect(sent(fake)).toEqual(['select 5', 'select 2']);
    await conn.close();
  });
});

describe('cancelTimeoutMs', () => {
  it('no acknowledgement: the connection is closed with ECANCEL_TIMEOUT', async () => {
    const fake = server({ attention: () => [] });
    const conn = await openWith(fake, { cancelTimeoutMs: 30 });
    const closed = new Promise<AseError | undefined>((resolve) => conn.once('close', resolve));
    const first = conn.query(WAIT);
    const second = conn.query('select 1');
    await untilSent(fake);
    const started = Date.now();
    await conn.cancel();
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    const error = await rejection(first);
    expect(error).toMatchObject({ code: 'ECANCEL_TIMEOUT', cause: { code: 'ECANCEL' } });
    expect(error.message).toMatch(/did not acknowledge the cancel within 30 ms/);
    expect(await closed).toBe(error);
    expect(conn.state).toBe('closed');
    expect(await rejection(second)).toMatchObject({ code: 'ECLOSED' });
  });

  it('covers the probes too', async () => {
    const fake = server({ probe: () => [] });
    const conn = await openWith(fake, { cancelTimeoutMs: 30 });
    const queried = conn.query(WAIT);
    await untilSent(fake);
    await conn.cancel();
    expect(await rejection(queried)).toMatchObject({ code: 'ECANCEL_TIMEOUT' });
    expect(sent(fake)).toEqual([WAIT, 'ATTN', 'SYNC 1']);
  });

  it('is off once the cancel is over, and when the connection is destroyed meanwhile', async () => {
    const fake = server();
    const conn = await openWith(fake, { cancelTimeoutMs: 20 });
    const queried = conn.query(WAIT);
    await untilSent(fake);
    await conn.cancel();
    expect(await rejection(queried)).toMatchObject({ code: 'ECANCEL' });
    await sleep(40);
    await expectInStep(conn);

    const silent = server({ attention: () => [] });
    const other = await openWith(silent, { cancelTimeoutMs: 20 });
    const reasons: (AseError | undefined)[] = [];
    other.on('close', (error) => reasons.push(error));
    const waiting = other.query(WAIT);
    await untilSent(silent);
    void other.cancel();
    other.destroy();
    expect(await rejection(waiting)).toMatchObject({ code: 'ECLOSED' });
    await sleep(40);
    expect(reasons).toEqual([undefined]);
    await conn.close();
  });
});

describe('timeoutMs and requestTimeoutMs', () => {
  it('a request that takes too long is cancelled: ETIMEOUT, and the connection stays usable', async () => {
    const fake = server();
    const conn = await open(fake);
    const started = Date.now();
    const error = await rejection(conn.query(WAIT, undefined, { timeoutMs: 30 }));
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    expect(error).toBeInstanceOf(AseError);
    expect(error).toMatchObject({
      code: 'ETIMEOUT',
      message: 'the request took over 30 ms and was cancelled',
    });
    expect(sent(fake)).toEqual([WAIT, 'ATTN', 'SYNC 1']);
    await expectInStep(conn);
    await conn.close();
  });

  it("requestTimeoutMs is every request's default; a request's own timeoutMs wins, 0 for none", async () => {
    const fake = server();
    const conn = await openWith(fake, { requestTimeoutMs: 30 });
    expect(await rejection(conn.query(WAIT))).toMatchObject({ code: 'ETIMEOUT' });
    expect(await rejection(conn.execute(WAIT).collect())).toMatchObject({ code: 'ETIMEOUT' });

    const unbounded = conn.query(WAIT, undefined, { timeoutMs: 0 });
    await sleep(60);
    expect(sent(fake).filter((s) => s === 'ATTN')).toHaveLength(2);
    await conn.cancel();
    expect(await rejection(unbounded)).toMatchObject({ code: 'ECANCEL' });
    await conn.close();
  });

  it('counts from the send: a request waiting for its turn is not timed out', async () => {
    const fake = server();
    const conn = await open(fake);
    const slow = conn.query(WAIT);
    const queued = conn.query('select 1', undefined, { timeoutMs: 20 });
    await sleep(50);
    fake.send(serverPackets(select(2)));
    expect((await slow).rows).toHaveLength(2);
    expect((await queued).rows).toEqual([{ a: 1 }]);
    expect(sent(fake)).toEqual([WAIT, 'select 1']);
    await conn.close();
  });

  it('is off once the response is in', async () => {
    const fake = server();
    const conn = await open(fake);
    await conn.query('select 1', undefined, { timeoutMs: 20 });
    await sleep(40);
    expect(sent(fake)).toEqual(['select 1']);
    await conn.close();
  });

  it('a streamed execution throws ETIMEOUT at the point the loop has reached', async () => {
    const fake = server();
    const conn = await open(fake);
    const error = await rejection(
      (async () => {
        for await (const _ of conn.execute(WAIT, undefined, { timeoutMs: 20 })) {
          // Nothing arrives.
        }
      })(),
    );
    expect(error).toMatchObject({ code: 'ETIMEOUT' });
    await expectInStep(conn);
    await conn.close();
  });

  it('does not count the time reading is paused for a slow reader (D51)', async () => {
    const fake = server();
    const conn = await open(fake);
    const execution = conn.execute('select 3000', undefined, { highWaterMark: 5, timeoutMs: 30 });
    // Not read for 4 timeouts: the transport pauses once 5 events wait,
    // with most of the response still to come.
    await sleep(120);
    let rows = 0;
    for await (const _ of execution.rows()) {
      if (++rows % 1000 === 0) await sleep(40);
    }
    expect(rows).toBe(3000);
    expect(sent(fake)).toEqual(['select 3000']);
    await expectInStep(conn);
    await conn.close();
  });

  it("counts the server's time on either side of a pause", async () => {
    // A server that sends part of a result, then stalls.
    let stall: Buffer[] = [];
    const fake = scripted((sql) => {
      if (sql !== 'stall') return select(Number(sql.slice(7)));
      stall = serverPackets(select(400).slice(0, -1), 0);
      return null;
    });
    const conn = await open(fake);
    const started = Date.now();
    const execution = conn.execute('stall', undefined, { highWaterMark: 5, timeoutMs: 60 });
    await untilSent(fake);
    await sleep(20);
    fake.send(stall);
    // Paused for longer than the timeout: no cancel yet.
    await sleep(100);
    expect(sent(fake)).toEqual(['stall']);
    const error = await rejection(
      (async () => {
        for await (const _ of execution.rows()) {
          // The server stays quiet after these rows.
        }
      })(),
    );
    expect(error).toMatchObject({ code: 'ETIMEOUT' });
    // 20 ms before the rows and about 40 after them, plus the 100 ms paused.
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    expect(sent(fake)).toEqual(['stall', 'ATTN', 'SYNC 1']);
    await conn.close();
  });

  it('rejects a timeout that is no time, before anything is sent', async () => {
    const fake = server();
    const conn = await open(fake);
    await expect(conn.query('select 1', undefined, { timeoutMs: -1 })).rejects.toThrow(RangeError);
    await expect(conn.query('select 1', undefined, { timeoutMs: 1.5 })).rejects.toThrow(
      /timeoutMs must be an integer/,
    );
    await expect(conn.ping({ timeoutMs: Number.NaN })).rejects.toThrow(RangeError);
    expect(sent(fake)).toEqual([]);
    await conn.close();
  });
});

describe('signal', () => {
  it('aborting cancels the request in flight: ECANCEL, the reason as its cause', async () => {
    const fake = server();
    const conn = await open(fake);
    const controller = new AbortController();
    const queried = conn.query(WAIT, undefined, { signal: controller.signal });
    await untilSent(fake);
    const reason = new Error('the user pressed stop');
    controller.abort(reason);
    const error = await rejection(queried);
    expect(error).toBeInstanceOf(AseError);
    expect(error).toMatchObject({ code: 'ECANCEL', message: 'the request was aborted' });
    expect(error.cause).toBe(reason);
    expect(sent(fake)).toEqual([WAIT, 'ATTN', 'SYNC 1']);
    await expectInStep(conn);
    await conn.close();
  });

  it('already aborted: the request is never sent', async () => {
    const fake = server();
    const conn = await open(fake);
    const signal = AbortSignal.abort();
    expect(await rejection(conn.query('select 1', undefined, { signal }))).toMatchObject({
      code: 'ECANCEL',
    });
    expect(await rejection(conn.callProcedure('p', [], { signal }))).toMatchObject({
      code: 'ECANCEL',
    });
    expect(await rejection(conn.ping({ signal }))).toMatchObject({ code: 'ECANCEL' });
    const execution = conn.execute('select 1', undefined, { signal });
    expect(await rejection(execution.collect())).toMatchObject({ code: 'ECANCEL' });
    await expectInStep(conn);
    expect(sent(fake)).toEqual(['select 2']);
    await conn.close();
  });

  it('aborted while it waits for its turn: rejects at once, and is never sent', async () => {
    const fake = server();
    const conn = await open(fake);
    const controller = new AbortController();
    const first = conn.query(WAIT);
    const second = conn.query('select 1', undefined, { signal: controller.signal });
    const third = conn.query('select 3');
    await untilSent(fake);
    controller.abort();
    expect(await rejection(second)).toMatchObject({ code: 'ECANCEL' });
    // The one in flight is not the signal's to cancel.
    expect(sent(fake)).toEqual([WAIT]);
    fake.send(serverPackets(select(1)));
    await first;
    expect((await third).rows).toHaveLength(3);
    expect(sent(fake)).toEqual([WAIT, 'select 3']);
    await conn.close();
  });

  it('one signal for many requests: a single listener, and no effect once they are over', async () => {
    const fake = server();
    const conn = await open(fake);
    const controller = new AbortController();
    const { signal } = controller;
    const queries = Array.from({ length: 30 }, () => conn.query('select 1', undefined, { signal }));
    expect(getEventListeners(signal, 'abort')).toHaveLength(1);
    await Promise.all(queries);
    controller.abort();
    await tick();
    expect(sent(fake)).toEqual(Array.from({ length: 30 }, () => 'select 1'));
    await expectInStep(conn);
    await conn.close();
  });

  it('one signal cancels the request in flight and those queued behind it', async () => {
    const fake = server();
    const conn = await open(fake);
    const controller = new AbortController();
    const { signal } = controller;
    const queries = [WAIT, 'select 1', 'select 2'].map((sql) =>
      conn.query(sql, undefined, { signal }),
    );
    const outcomes = queries.map(rejection);
    await untilSent(fake);
    controller.abort();
    for (const error of await Promise.all(outcomes))
      expect(error).toMatchObject({ code: 'ECANCEL' });
    expect(sent(fake)).toEqual([WAIT, 'ATTN', 'SYNC 1']);
    await expectInStep(conn);
    await conn.close();
  });

  it('stops a loop that is still reading what arrived, after the whole response is in', async () => {
    const fake = server();
    const conn = await open(fake);
    const controller = new AbortController();
    const execution = conn.execute('select 500', undefined, { signal: controller.signal });
    await untilSent(fake);
    await tick();
    await tick();
    // The response has been read; its rows wait for the loop.
    expect(conn.state).toBe('ready');
    let seen = 0;
    const error = await rejection(
      (async () => {
        for await (const _ of execution.rows()) {
          if (++seen === 3) controller.abort();
        }
      })(),
    );
    expect(error).toMatchObject({ code: 'ECANCEL', message: 'the request was aborted' });
    expect(seen).toBe(3);
    // Nothing is in flight: nothing to cancel on the wire.
    expect(sent(fake)).toEqual(['select 500']);
    await expectInStep(conn);
    await conn.close();
  });

  it('must be an AbortSignal', async () => {
    const conn = await open(server());
    const signal = { aborted: false } as unknown as AbortSignal;
    await expect(conn.query('select 1', undefined, { signal })).rejects.toThrow(
      'signal must be an AbortSignal',
    );
    await expect(conn.ping({ signal })).rejects.toThrow(TypeError);
    await conn.close();
  });
});

describe('conn.cancel()', () => {
  it('with nothing in flight: resolves, and sends nothing', async () => {
    const fake = server();
    const conn = await open(fake);
    await conn.cancel();
    await conn.query('select 1');
    await conn.cancel();
    expect(sent(fake)).toEqual(['select 1']);
    await conn.close();
    await conn.cancel();
  });

  it('cancels the request in flight, and leaves those waiting for their turn', async () => {
    const fake = server();
    const conn = await open(fake);
    const first = conn.query(WAIT);
    const second = conn.query('select 2');
    await untilSent(fake);
    await conn.cancel();
    expect(await rejection(first)).toMatchObject({ code: 'ECANCEL' });
    expect((await second).rows).toHaveLength(2);
    expect(sent(fake)).toEqual([WAIT, 'ATTN', 'SYNC 1', 'select 2']);
    await conn.close();
  });

  it('cancels a procedure call', async () => {
    const fake = scripted((_, message) =>
      isAttention(message) || sqlOf(message) !== undefined ? select(1) : null,
    );
    const conn = await open(fake);
    const called = conn.callProcedure('slow_p', [1]);
    await untilSent(fake);
    await conn.cancel();
    expect(await rejection(called)).toMatchObject({ code: 'ECANCEL' });
    expect(sent(fake)).toEqual(['exec slow_p', 'ATTN', 'SYNC 1']);
    await conn.close();
  });
});

describe('ping()', () => {
  it('asks for a session option, in its turn, and resolves with nothing', async () => {
    const fake = server();
    const conn = await open(fake);
    const first = conn.query('select 1');
    const pinged = conn.ping();
    const last = conn.query('select 2');
    expect(await pinged).toBeUndefined();
    await Promise.all([first, last]);
    expect(sent(fake)).toEqual(['select 1', 'LIST 3', 'select 2']);
    // OPTIONCMD LIST STAT_TIME: A6, length 3, command 3, option 3, no argument (03 §7.2).
    expect(fake.received[3]?.payload.toString('hex')).toBe('a60300030300');
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it('rejects on a closed connection', async () => {
    const conn = await open(server());
    await conn.close();
    expect(await rejection(conn.ping())).toMatchObject({ code: 'ECLOSED' });
  });

  it('with a timeout: ETIMEOUT when the server is slow to answer, the connection kept', async () => {
    const fake = server({ ping: () => [] });
    const conn = await open(fake);
    expect(await rejection(conn.ping({ timeoutMs: 20 }))).toMatchObject({ code: 'ETIMEOUT' });
    expect(sent(fake)).toEqual(['LIST 3', 'ATTN', 'SYNC 1']);
    await expectInStep(conn);
    await conn.close();
  });

  it('a server error rejects it', async () => {
    const fake = server({
      ping: () => [[returnStatusBytes('le', 0), doneBytes('le', DoneStatus.ERROR)]],
    });
    const conn = await open(fake);
    expect(await rejection(conn.ping())).toMatchObject({ code: 'ESERVER' });
    await conn.close();
  });
});

describe('the cancel captures, replayed', () => {
  it.each([
    {
      file: 'jconnect/cancel',
      sql: "waitfor delay '00:00:05' select 1",
      next: "select 'after cancel' as s",
      rows: [{ s: 'after cancel' }],
    },
    {
      file: 'jtds/cancel',
      sql: "waitfor delay '00:00:05' select 1",
      next: "select 'after cancel' as s",
      rows: [{ s: 'after cancel' }],
    },
    {
      file: 'node-spike/cancel-attention',
      sql: "waitfor delay '00:00:05' select 'not cancelled' as x",
      next: "select 'still usable' as after_cancel",
      rows: [{ after_cancel: 'still usable' }],
    },
  ])(
    '$file: the acknowledgement ASE sent ends the request, and the next one is answered',
    async ({ file, sql, next, rows }) => {
      const { conn, server: fake } = await replay(file);
      const controller = new AbortController();
      const queried = conn.query(sql, undefined, { signal: controller.signal });
      for (let i = 0; i < 100 && fake.received.length < 3; i++) await tick();
      controller.abort();
      expect(await rejection(queried)).toMatchObject({ code: 'ECANCEL' });
      expect(conn.state).toBe('ready');
      expect((await conn.query(next)).rows).toEqual(rows);
      await conn.close();
    },
  );
});

describe("the driver's own cancels, as ASE answered them (test/fixtures/captures/driver)", () => {
  it.each([
    // The response was complete when the attention arrived: its acknowledgement comes alone.
    { file: 'driver/cancel-race-ase160', probes: 1 },
    // A result cut short on a token boundary, the DONE(ATTN) at its end.
    { file: 'driver/cancel-rows-ase160', probes: 1 },
    // 16.0 threw the first probe away, answering it with a bare DONE.
    { file: 'driver/cancel-request-discarded-ase160', probes: 2 },
    // 15.7 did the same to a language command, after cutting the request short.
    { file: 'driver/cancel-language-discarded-ase157', probes: 2 },
    // 15.7 sent a DONE nobody asked for after the acknowledgement.
    { file: 'driver/cancel-stray-done-ase157', probes: 2 },
  ])('$file: in step after $probes probe(s)', async ({ file, probes }) => {
    const { fake, capture } = recorded(file);
    // After the login, the password exchange and the setup batch: the request, then its attention.
    const first = capture.messages.c2s.findIndex((m) => m.type === PacketType.ATTN) - 1;
    const theirs = capture.messages.c2s.slice(first);
    const conn = await openWith(fake, { database: 'ase_node_test' });
    const controller = new AbortController();
    const cancelled = sqlOf(theirs[0] as { payload: Buffer }) as string;
    const queried = rejection(conn.query(cancelled, undefined, { signal: controller.signal }));
    await untilSent(fake, first - 1);
    controller.abort();
    expect(await queried).toMatchObject({ code: 'ECANCEL' });
    expect(sent(fake).filter((what) => what.startsWith('SYNC'))).toHaveLength(probes);
    // The request after the cancel gets its own answer.
    expect((await conn.query('select 12345 as marker')).rows).toEqual([{ marker: 12345 }]);
    await conn.close();
    // Given what the server sent, the driver sends what it sent then, byte for byte.
    expect(fake.received.slice(first).map((m) => m.payload.toString('hex'))).toEqual(
      theirs.map((m) => m.payload.toString('hex')),
    );
  });
});

/**
 * A server that plays a capture back: each message of the client gets
 * what the server sent between it and the client's next message, and the
 * last one (the logout) the end of the stream after that.
 */
function recorded(file: string): { fake: FakeServer; capture: Capture } {
  const capture = loadCapture(file);
  const replies: Buffer[][] = [];
  let inMessage = false;
  for (const packet of capture.packets) {
    if (packet.dir === 's2c') {
      replies.at(-1)?.push(packet.bytes);
      continue;
    }
    if (!inMessage) replies.push([]);
    inMessage = (packet.status & PacketStatus.EOM) === 0;
  }
  const fake = new FakeServer((_, index) => ({
    packets: replies[index] ?? [],
    close: index === replies.length - 1,
  }));
  return { fake, capture };
}

/** `tokens` as one packet of the scripted server: a whole response, unless `status` says otherwise. */
function serverPackets(tokens: readonly Buffer[], status: number = PacketStatus.EOM): Buffer[] {
  const body = Buffer.concat(tokens);
  const packet = Buffer.alloc(8 + body.length);
  writeHeader(packet, 0, {
    type: PacketType.RESPONSE,
    status,
    length: packet.length,
  });
  body.copy(packet, 8);
  return [packet];
}
