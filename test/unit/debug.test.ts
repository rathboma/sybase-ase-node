// Observability (ARCHITECTURE "Public API"): the `debug` hook's packet,
// token and state events, `sybase-ase-node/debug`'s capture files, and the
// diagnostics_channel tracing of queries. Sessions replay jTDS's select1
// capture, so what the hook records can be held against the original bytes.

import { execFileSync } from 'node:child_process';
import { tracingChannel } from 'node:diagnostics_channel';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { type Connection, connect } from '../../src/connection.ts';
import { type CaptureRecord, captureTraffic } from '../../src/debug.ts';
import {
  type DebugEvent,
  type DebugHook,
  QUERY_CHANNEL,
  type QueryTraceContext,
} from '../../src/diagnostics.ts';
import { ServerError } from '../../src/errors.ts';
import { PacketType } from '../../src/protocol/packet.ts';
import { TokenCode } from '../../src/protocol/tokens/index.ts';
import { loadCapture } from '../helpers/captures.ts';
import { FakeServer, serverMessage } from '../helpers/fake-server.ts';
import { doneBytes, eedBytes, tokenBytes } from '../helpers/tokens.ts';

const SELECT = "select 1 as one, 'abc' as s, getdate() as d";
const source = loadCapture('jtds/select1');

/**
 * A server answering with jTDS's select1 capture, message by message: the
 * login response, the answer to jTDS's setup batch (for ours), the select's
 * and the logout's, then a close. `extra` answers anything else.
 */
function replayServer(extra?: (sql: string) => Buffer[]): FakeServer {
  const answer = (i: number): Buffer[] =>
    (source.messages.s2c[i]?.packets ?? []).map((p) => p.bytes);
  return new FakeServer((message, index) => {
    if (message.payload[0] === TokenCode.LOGOUT) return { packets: answer(3), close: true };
    if (index < 2) return { packets: answer(index) };
    const sql = message.payload.subarray(6).toString('utf8');
    if (sql === SELECT) return { packets: answer(2) };
    if (extra !== undefined) return { packets: extra(sql) };
    throw new Error(`no answer to ${sql}`);
  });
}

function open(server: FakeServer, debug?: DebugHook): Promise<Connection> {
  return connect({ host: 'fake', user: 'u', socket: server.socket, ...(debug && { debug }) });
}

/** One `select 1` session, its events in order. */
async function recordSession(): Promise<{ events: DebugEvent[]; server: FakeServer }> {
  const events: DebugEvent[] = [];
  const server = replayServer();
  const conn = await open(server, (event) => events.push(event));
  await conn.query(SELECT);
  await conn.close();
  return { events, server };
}

describe('the debug hook', () => {
  it('hears every packet the server sent, byte for byte, header included', async () => {
    const { events } = await recordSession();
    const received = events.flatMap((e) => (e.kind === 'packet' && e.dir === 's2c' ? [e] : []));
    expect(received.map((e) => e.bytes.toString('hex'))).toEqual(
      source.packets.filter((p) => p.dir === 's2c').map((p) => p.bytes.toString('hex')),
    );
  });

  it('hears every packet the driver sent', async () => {
    const { events, server } = await recordSession();
    const sent = events.flatMap((e) => (e.kind === 'packet' && e.dir === 'c2s' ? [e.bytes] : []));
    // Whole packets: each header's length is its size, and EOM ends each message.
    for (const bytes of sent) expect(bytes.readUInt16BE(2)).toBe(bytes.length);
    expect(sent.map((b) => b[1] === 1)).toEqual([false, true, true, true, true]);
    expect(sent.map((b) => b.length)).toEqual(server.received.flatMap((m) => m.packetLengths));
    const payload = Buffer.concat(sent.map((b) => b.subarray(8)));
    expect(payload).toEqual(Buffer.concat(server.received.map((m) => m.payload)));
    expect(sent.map((b) => b[0])).toEqual([
      PacketType.LOGIN,
      PacketType.LOGIN,
      PacketType.NORMAL,
      PacketType.NORMAL,
      PacketType.NORMAL,
    ]);
  });

  it('hears each token after the packet that completed it', async () => {
    const { events } = await recordSession();
    const outline = events.flatMap((e) =>
      e.kind === 'packet' ? [`${e.dir}`] : e.kind === 'token' ? [e.token.type] : [],
    );
    expect(outline).toEqual([
      'c2s',
      'c2s',
      's2c',
      ...['ENVCHANGE', 'INFO', 'ENVCHANGE', 'INFO', 'ENVCHANGE', 'INFO', 'ENVCHANGE'],
      ...['LOGINACK', 'CAPABILITY', 'DONE'],
      'c2s',
      's2c',
      ...['DONE', 'DONE', 'DONE', 'DONE'],
      'c2s',
      's2c',
      ...['ROWFMT2', 'CONTROL', 'ROW', 'DONE'],
      'c2s',
      's2c',
      'DONE',
    ]);
    const row = events.find((e) => e.kind === 'token' && e.token.type === 'ROW');
    expect(row).toMatchObject({
      token: { values: [1, 'abc', expect.stringMatching(/^2026-10-12 \d{2}:\d{2}:\d{2}\.\d{3}$/)] },
    });
  });

  it('hears the state changes from the login to the close', async () => {
    const { events } = await recordSession();
    expect(events.flatMap((e) => (e.kind === 'state' ? [`${e.from} → ${e.to}`] : []))).toEqual([
      'loggingIn → ready',
      'ready → busy',
      'busy → ready',
      'ready → closing',
      'closing → closed',
    ]);
  });

  it('hears a token the driver skips, with its code and length', async () => {
    const events: DebugEvent[] = [];
    const server = replayServer(() =>
      serverMessage([
        tokenBytes('le', TokenCode.EVENTNOTICE, (w) => w.bytes(Buffer.from('abcde'))),
        doneBytes('le'),
      ]),
    );
    const conn = await open(server, (event) => events.push(event));
    await conn.query('select 2');
    await conn.close();
    expect(events.filter((e) => e.kind === 'token' && e.token.type === 'EVENTNOTICE')).toEqual([
      {
        kind: 'token',
        token: { type: 'EVENTNOTICE', skipped: true, code: TokenCode.EVENTNOTICE, length: 5 },
      },
    ]);
  });

  it('does not let a hook that throws upset the connection: the error is uncaught', async () => {
    const boom = new Error('hook failed');
    const uncaught: unknown[] = [];
    const listeners = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', (error) => uncaught.push(error));
    try {
      const conn = await open(replayServer(), () => {
        throw boom;
      });
      const result = await conn.query(SELECT);
      expect(result.rows).toHaveLength(1);
      await conn.close();
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.removeAllListeners('uncaughtException');
      for (const listener of listeners) process.on('uncaughtException', listener);
    }
    expect(uncaught.length).toBeGreaterThan(10);
    expect(uncaught.every((error) => error === boom)).toBe(true);
  });

  it('must be a function', async () => {
    await expect(
      connect({ host: 'fake', user: 'u', debug: 'yes' as unknown as DebugHook }),
    ).rejects.toThrow(TypeError);
  });
});

describe('captureTraffic (sybase-ase-node/debug)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'debug-test-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const DUMP = fileURLToPath(new URL('../../tools/capture-dump.mjs', import.meta.url));

  const parse = (text: string): CaptureRecord[] =>
    text
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as CaptureRecord);
  const records = (file: string): CaptureRecord[] => parse(readFileSync(file, 'utf8'));

  /**
   * A stream that keeps everything written to it. (Reading a PassThrough
   * back with one `read()` doesn't do: from Node 26 that returns only the
   * first chunk buffered.)
   */
  function sink(): { stream: Writable; text: () => string } {
    const chunks: Buffer[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk);
        callback();
      },
    });
    return { stream, text: () => Buffer.concat(chunks).toString('utf8') };
  }

  it('writes a file the capture tools read like a proxy recording', async () => {
    const file = join(dir, 'select1.jsonl');
    const capture = captureTraffic(file);
    const conn = await open(replayServer(), capture.hook());
    await conn.query(SELECT);
    await conn.close();
    await capture.close();

    const recorded = loadCapture(file);
    expect(recorded.byteOrder).toBe('le');
    expect(recorded.messages.s2c.map((m) => m.payload)).toEqual(
      source.messages.s2c.map((m) => m.payload),
    );
    expect(recorded.messages.c2s.map((m) => m.type)).toEqual([
      PacketType.LOGIN,
      PacketType.NORMAL,
      PacketType.NORMAL,
      PacketType.NORMAL,
    ]);

    const lines = records(file);
    expect(Object.keys(lines[0] ?? {})).toEqual([
      'conn',
      'dir',
      'seq',
      't',
      'type',
      'status',
      'len',
      'hex',
    ]);
    expect(lines.every((r) => r.conn === 1 && r.len === r.hex.length / 2)).toBe(true);
    for (const dir of ['c2s', 's2c']) {
      const mine = lines.filter((r) => r.dir === dir);
      expect(mine.map((r) => r.seq)).toEqual(mine.map((_, i) => i));
    }
    const times = lines.map((r) => r.t);
    expect(times).toEqual([...times].sort((a, b) => a - b));

    const dump = execFileSync(process.execPath, [DUMP, file], { encoding: 'utf8' });
    expect(dump).toContain('LOGINACK (13 B) status=5');
    expect(dump).toContain(`LANGUAGE (44 B) status=0x0 "${SELECT}"`);
    expect(dump).toContain('LOGOUT (1 B)');
    expect(dump).toContain('DONE (8 B) status=0x0(FINAL)');
  });

  it('numbers the connections of each hook, and starts a new one after a close', async () => {
    const { stream, text } = sink();
    const capture = captureTraffic(stream);
    const hook = capture.hook();
    for (const debug of [capture.hook(), hook, hook]) {
      const conn = await open(replayServer(), debug);
      await conn.close();
    }
    await capture.close();
    // A stream passed in is left open.
    expect(stream.writableEnded).toBe(false);
    const lines = parse(text());
    expect([...new Set(lines.map((r) => r.conn))]).toEqual([1, 2, 3]);
    for (const conn of [1, 2, 3]) {
      const first = lines.find((r) => r.conn === conn);
      expect(first).toMatchObject({ dir: 'c2s', seq: 0, type: PacketType.LOGIN });
    }
  });

  it('records nothing once closed', async () => {
    const { stream, text } = sink();
    const capture = captureTraffic(stream);
    const hook = capture.hook();
    await capture.close();
    const conn = await open(replayServer(), hook);
    await conn.close();
    expect(text()).toBe('');
  });

  it('reports a file it could not write when closed', async () => {
    const capture = captureTraffic(join(dir, 'no-such-dir', 'x.jsonl'));
    const conn = await open(replayServer(), capture.hook());
    await conn.close();
    await expect(capture.close()).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('the sybase-ase-node:query tracing channel', () => {
  const channel = tracingChannel<unknown, QueryTraceContext>(QUERY_CHANNEL);

  /** Runs `fn` with every event of the channel recorded as `[event, context]`. */
  async function traced(
    fn: () => Promise<void>,
  ): Promise<[string, QueryTraceContext & Record<string, unknown>][]> {
    const seen: [string, QueryTraceContext & Record<string, unknown>][] = [];
    const record =
      (name: string) =>
      (context: QueryTraceContext): void => {
        seen.push([name, { ...context }]);
      };
    const handlers = {
      start: record('start'),
      end: record('end'),
      asyncStart: record('asyncStart'),
      asyncEnd: record('asyncEnd'),
      error: record('error'),
    };
    channel.subscribe(handlers);
    try {
      await fn();
    } finally {
      channel.unsubscribe(handlers);
    }
    return seen;
  }

  it('traces a query from start to result', async () => {
    const conn = await open(replayServer());
    const seen = await traced(async () => {
      await conn.query(SELECT);
    });
    await conn.close();
    expect(seen.map(([name]) => name)).toEqual(['start', 'end', 'asyncStart', 'asyncEnd']);
    const [, start] = seen[0] ?? [];
    expect(start).toEqual({
      sql: SELECT,
      connection: conn,
      host: 'fake',
      port: 5000,
      user: 'u',
      database: 'master',
      spid: 119,
    });
    const [, done] = seen[3] ?? [];
    expect(done?.result).toMatchObject({ rowCounts: [1], rows: [{ one: 1, s: 'abc' }] });
  });

  it('traces a server error', async () => {
    const conn = await open(
      replayServer(() =>
        serverMessage([
          eedBytes('le', { number: 208, severity: 16, message: 'nope not found.' }),
          doneBytes('le', 0x2),
        ]),
      ),
    );
    const seen = await traced(async () => {
      await expect(conn.query('select * from nope')).rejects.toThrow(ServerError);
    });
    await conn.close();
    expect(seen.map(([name]) => name)).toEqual(['start', 'end', 'error', 'asyncStart', 'asyncEnd']);
    const [, error] = seen[2] ?? [];
    expect(error?.error).toBeInstanceOf(ServerError);
    expect(error?.sql).toBe('select * from nope');
  });

  it('publishes nothing without subscribers', async () => {
    expect(channel.hasSubscribers).toBe(false);
    const conn = await open(replayServer());
    const result = await conn.query(SELECT);
    expect(result.rows).toHaveLength(1);
    await conn.close();
  });
});
