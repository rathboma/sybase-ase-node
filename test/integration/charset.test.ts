// The session charset after login (docs/protocol/01 §6.3, 02 §5): the
// driver follows the server's CHARSET ENVCHANGE, so text a user changes
// the conversion of with `set char_convert` still reads and writes right.
// On a utf8 server the client and server charsets are the same, so these
// hold trivially there; the iso_1 server is the one that tells.

import { afterEach, expect, it } from 'vitest';
import { resolveConfig } from '../../src/config.ts';
import { openSession, type Session } from '../../src/session/session.ts';
import type { Value } from '../../src/types/values.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;

const open: Session[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

/** A session for running SQL, which the public API can't do yet (M3.3). */
async function session(): Promise<Session> {
  const s = await openSession(resolveConfig({ host, port, user, password, database }));
  open.push(s);
  return s;
}

/** The rows of `sql`'s result sets, all together. */
async function rows(s: Session, sql: string): Promise<(readonly Value[])[]> {
  const { tokens } = await s.runSql(sql);
  return tokens.flatMap((t) => (t.type === 'ROW' ? [t.values] : []));
}

/** A temp table holding 'café', inserted while utf8 is converted as usual. */
async function withCafe(s: Session): Promise<void> {
  await s.runSql(`create table #names (name varchar(20)) insert #names values ('café')`);
  expect(await rows(s, 'select name from #names')).toEqual([['café']]);
}

describeIntegration('set char_convert', () => {
  // `set char_convert off` is the usual advice for error 2402 ("Error
  // converting characters into server's character set"). The server then
  // sends and expects its own charset's bytes, and says so with an
  // ENVCHANGE whose new value is empty and whose old value is the client
  // charset it was converting to (utf8), not the server's.
  it('off: stored text reads back in the server charset', async () => {
    const s = await session();
    await withCafe(s);
    await s.runSql('set char_convert off');
    // The iso_1 server sends é as 0xE9; decoded as utf8 that is U+FFFD.
    expect(await rows(s, 'select name from #names')).toEqual([['café']]);
  });

  it('off: SQL text goes out in the server charset', async () => {
    const s = await session();
    await withCafe(s);
    await s.runSql('set char_convert off');
    // Sent as utf8, the literal arrives on the iso_1 server as 'cafÃ©'.
    expect(await rows(s, `select count(*) from #names where name = 'café'`)).toEqual([[1]]);
  });

  it('off, then on again: text reads and writes as before', async () => {
    const s = await session();
    await withCafe(s);
    await s.runSql('set char_convert off');
    // The iso_1 server answers with an ENVCHANGE to iso_1, though it goes
    // back to converting to and from utf8 (@@client_csname says so).
    await s.runSql('set char_convert on');
    expect(await rows(s, 'select name from #names')).toEqual([['café']]);
    expect(await rows(s, `select count(*) from #names where name = 'café'`)).toEqual([[1]]);
  });

  it('off, then a charset by name: followed though no ENVCHANGE says so', async () => {
    const s = await session();
    await withCafe(s);
    await s.runSql('set char_convert off');
    // ASE converts to utf8 again but sends no ENVCHANGE and no message.
    await s.runSql('set char_convert utf8');
    expect(s.charset).toBe('utf8');
    expect(await rows(s, 'select name from #names')).toEqual([['café']]);
    expect(await rows(s, `select count(*) from #names where name = 'café'`)).toEqual([[1]]);
  });

  it('off in the same batch as a select: its rows read right too', async () => {
    const s = await session();
    await withCafe(s);
    expect(await rows(s, 'set char_convert off select name from #names')).toEqual([['café']]);
  });
});
