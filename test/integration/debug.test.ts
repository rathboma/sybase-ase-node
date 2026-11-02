// The debug hook and sybase-ase-node/debug against the live server: a
// recorded `select 1` session reads back in the capture tools, and the
// query tracing channel sees the query.

import { execFileSync } from 'node:child_process';
import { tracingChannel } from 'node:diagnostics_channel';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, it } from 'vitest';
import { connect } from '../../src/connection.ts';
import { captureTraffic } from '../../src/debug.ts';
import { type DebugEvent, QUERY_CHANNEL, type QueryTraceContext } from '../../src/diagnostics.ts';
import { loadCapture } from '../helpers/captures.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;
const DUMP = fileURLToPath(new URL('../../tools/capture-dump.mjs', import.meta.url));

describeIntegration('debugging a live session', () => {
  const dir = mkdtempSync(join(tmpdir(), 'debug-integration-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('records a select 1 session that tools/capture-dump.mjs reads', async () => {
    const file = join(dir, 'select1.jsonl');
    const capture = captureTraffic(file);
    const hook = capture.hook();
    const events: DebugEvent[] = [];
    const conn = await connect({
      host,
      port,
      user,
      password,
      database,
      debug: (event) => {
        events.push(event);
        hook(event);
      },
    });
    const result = await conn.query('select 1 as one');
    expect(result.rows).toEqual([{ one: 1 }]);
    await conn.close();
    await capture.close();

    const dump = execFileSync(process.execPath, [DUMP, file], { encoding: 'utf8' });
    expect(dump).toMatch(/LOGINACK \(13 B\) status=5 tds=5\.0\.0\.0 prog="ASE"/);
    expect(dump).toContain('LANGUAGE (16 B) status=0x0 "select 1 as one"');
    // The outline stops at the select's ROW, so its DONE isn't shown; the
    // setup batch's and the logout's are.
    expect(dump).toContain('LOGOUT (1 B)');
    expect(dump).toMatch(/DONE \(8 B\) status=0x0\(FINAL\)/);

    // The file holds the whole session, as the test helpers read captures.
    const recorded = loadCapture(file);
    expect(recorded.byteOrder).toBe('le');
    const sent = events.filter((e) => e.kind === 'packet' && e.dir === 'c2s').length;
    const received = events.filter((e) => e.kind === 'packet' && e.dir === 's2c').length;
    expect(recorded.packets.filter((p) => p.dir === 'c2s')).toHaveLength(sent);
    expect(recorded.packets.filter((p) => p.dir === 's2c')).toHaveLength(received);

    const tokens = events.flatMap((e) => (e.kind === 'token' ? [e.token.type] : []));
    expect(tokens).toContain('LOGINACK');
    expect(tokens).toContain('ROWFMT2');
    expect(tokens).toContain('ROW');
    const states = events.flatMap((e) => (e.kind === 'state' ? [`${e.from} → ${e.to}`] : []));
    expect(states).toEqual([
      'loggingIn → ready',
      'ready → busy',
      'busy → ready',
      'ready → closing',
      'closing → closed',
    ]);
  });

  it('traces a query on the sybase-ase-node:query channel', async () => {
    const conn = await connect({ host, port, user, password, database });
    const channel = tracingChannel<unknown, QueryTraceContext>(QUERY_CHANNEL);
    const contexts: QueryTraceContext[] = [];
    const handlers = {
      start: (context: QueryTraceContext) => contexts.push(context),
      end: () => {},
      asyncStart: () => {},
      asyncEnd: () => {},
      error: () => {},
    };
    channel.subscribe(handlers);
    try {
      await conn.query('select db_name() as db');
    } finally {
      channel.unsubscribe(handlers);
      await conn.close();
    }
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({
      sql: 'select db_name() as db',
      host,
      port,
      user,
      database,
      spid: expect.any(Number),
      result: { rows: [{ db: database }] },
    });
  });
});
