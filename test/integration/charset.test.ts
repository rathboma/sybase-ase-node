// The session charset (docs/protocol/01 §6.3, 02 §5): the client charset
// the login asks for (utf8, or the `charset` option), the server's when it
// refuses that, and the driver following the server's CHARSET ENVCHANGE,
// so text a user changes the conversion of with `set char_convert` still
// reads and writes right. On a utf8 server the client and server charsets
// are the same, so some hold trivially there; the iso_1 server is the one
// that tells. Unicode beyond the server charset is the other way round.

import { afterEach, expect, it } from 'vitest';
import { HIGH_HALVES } from '../../src/charset/ase-tables.ts';
import { resolveConfig } from '../../src/config.ts';
import { type Connection, connect } from '../../src/connection.ts';
import type { DebugEvent } from '../../src/diagnostics.ts';
import { type AseError, ServerError } from '../../src/errors.ts';
import { openSession } from '../../src/session/open.ts';
import type { Session } from '../../src/session/session.ts';
import type { Value } from '../../src/types/values.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;

const open: (Session | Connection)[] = [];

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

  it('mentioned under noexec or parseonly: nothing runs, and the connection carries on', async () => {
    // The check after `set char_convert` gets a bare DONE there (nothing printed).
    const conn = await connect({ host, port, user, password, database });
    open.push(conn);
    for (const mode of ['noexec', 'parseonly']) {
      await conn.query(`set ${mode} on`);
      const result = await conn.query("select name from sysobjects where name = 'char_convert'");
      expect(result.resultSets).toEqual([]);
      await conn.query('set char_convert off -- under noexec: not run');
      await conn.query(`set ${mode} off`);
      expect(conn.state).toBe('ready');
      expect(conn.charset).toBe('utf8');
      expect((await conn.query("select 'é' as e")).rows).toEqual([{ e: 'é' }]);
    }
  });

  it('with statistics time on: its number-0 messages aren’t taken for the charset', async () => {
    const conn = await connect({ host, port, user, password, database });
    open.push(conn);
    await conn.query('set statistics time on');
    await conn.query('set char_convert off');
    await conn.query('set char_convert on');
    expect(conn.state).toBe('ready');
    expect(conn.charset).toBe('utf8');
    expect((await conn.query("select 'é' as e")).rows).toEqual([{ e: 'é' }]);
  });

  it('chained mode: the driver’s own charset check opens no transaction (15.7 begins one for a select)', async () => {
    const conn = await connect({
      host,
      port,
      user,
      password,
      database,
      session: { chained: true },
    });
    open.push(conn);
    await conn.query("print 'char_convert'");
    expect(conn.inTransaction).toBe(false);
    for (const sql of ['set char_convert off', 'set char_convert on']) {
      await conn.query(sql);
      expect(conn.inTransaction).toBe(false);
    }
    expect(conn.charset).toBe('utf8');
    expect((await conn.query("select 'é' as e")).rows).toEqual([{ e: 'é' }]);
    await conn.query('commit');
  });
});

/** A connection with the test login and `charset`, closed after the test. */
async function connection(
  charset?: string,
  debug?: (event: DebugEvent) => void,
): Promise<Connection> {
  const conn = await connect({ host, port, user, password, database, charset, debug });
  open.push(conn);
  return conn;
}

/** The server's own charset (02 §5.1). */
async function serverCharset(conn: Connection): Promise<string> {
  const { rows } = await conn.query<[string]>(
    `select cs.name from master..syscharsets cs, master..sysconfigures c
     where c.name = 'default character set id' and cs.id = c.value
     and cs.type between 1000 and 1999`,
    [],
    { rowMode: 'array' },
  );
  return rows[0]?.[0] ?? '';
}

/** é as the server holds it: char(233) on an iso_1 server, its two UTF-8 bytes on a utf8 one. */
function storedE(server: string): string {
  return server === 'utf8' ? 'char(195) + char(169)' : 'char(233)';
}

async function rejection(promise: Promise<unknown>): Promise<AseError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(Error);
  return error as AseError;
}

describeIntegration('the client charset', () => {
  it('utf8 by default: é stored and é written both arrive as é', async () => {
    const conn = await connection();
    expect(conn.charset).toBe('utf8');
    const server = await serverCharset(conn);
    const { rows } = await conn.query(`select ${storedE(server)}, 'é'`, [], { rowMode: 'array' });
    expect(rows).toEqual([['é', 'é']]);
  });

  it('iso_1 asked for: the same, through the latin1 codec', async () => {
    const sent: Buffer[] = [];
    const conn = await connection('iso_1', (event) => {
      if (event.kind === 'packet' && event.dir === 'c2s') sent.push(Buffer.from(event.bytes));
    });
    expect(conn.charset).toBe('iso_1');
    const server = await serverCharset(conn);
    const { rows } = await conn.query(`select ${storedE(server)}, 'é'`, [], { rowMode: 'array' });
    expect(rows).toEqual([['é', 'é']]);
    // The literal went out as Latin-1: one byte, 0xE9.
    expect(sent.at(-1)?.includes(Buffer.from("'\xe9'", 'latin1'))).toBe(true);
  });

  it('cp850 asked for: ASE’s table, built in, and text it can’t hold refused before it is sent', async () => {
    const conn = await connection('cp850');
    expect(conn.charset).toBe('cp850');
    const server = await serverCharset(conn);
    const { rows } = await conn.query(`select ${storedE(server)}, 'é'`, [], { rowMode: 'array' });
    expect(rows).toEqual([['é', 'é']]);
    const error = await rejection(conn.query("select '€'"));
    expect(error.code).toBe('ECHARSET');
    expect(conn.state).toBe('ready');
    expect((await conn.query('select 1', [], { rowMode: 'array' })).rows).toEqual([[1]]);
  });

  it('a charset the server can’t convert to: its own, and text still right', async () => {
    // ascii_8 is a server charset with no conversion to or from the others:
    // EED 2401, then ENVCHANGE to "" (LIVE, 16.0 and 15.7).
    const conn = await connection('ascii_8');
    const server = await serverCharset(conn);
    expect(conn.charset).toBe(server);
    const { rows } = await conn.query(`select ${storedE(server)}, 'é'`, [], { rowMode: 'array' });
    expect(rows).toEqual([['é', 'é']]);
  });

  it('a charset with no codec: ECHARSET before anything is sent', async () => {
    const error = await rejection(connection('euccns'));
    expect(error.code).toBe('ECHARSET');
    expect(error.message).toContain('euccns');
  });
});

describeIntegration('text beyond the server charset (02 §5.3)', () => {
  const text = '中文 😀 é';

  it('a literal arrives whole: as univarchar on a server that can’t hold it', async () => {
    const conn = await connection();
    const server = await serverCharset(conn);
    const { rows, resultSets } = await conn.query(`select '${text}' as v`);
    expect(rows).toEqual([{ v: text }]);
    expect(resultSets[0]?.columns[0]?.type).toBe(server === 'utf8' ? 'varchar' : 'univarchar');
  });

  it('univarchar holds it on any server', async () => {
    const conn = await connection();
    const { rows } = await conn.query(
      `create table #u (u univarchar(20) null)
       insert #u values ('${text}')
       select u from #u`,
    );
    expect(rows).toEqual([{ u: text }]);
  });

  it('varchar holds it on a utf8 server; elsewhere 2402 aborts the batch', async () => {
    const conn = await connection();
    const server = await serverCharset(conn);
    const sql = `create table #v (v varchar(40) null)
       insert #v values ('${text}')
       select v from #v`;
    if (server === 'utf8') {
      expect((await conn.query(sql)).rows).toEqual([{ v: text }]);
    } else {
      const error = await rejection(conn.query(sql));
      expect(error).toBeInstanceOf(ServerError);
      expect(error).toMatchObject({ code: 'ESERVER', number: 2402 });
      // Not just the insert: the select after it never ran.
      expect((error as ServerError).partial?.resultSets).toEqual([]);
    }
  });

  it('convert to varchar where the server can’t hold it: `?`, without an error', async () => {
    const conn = await connection();
    const server = await serverCharset(conn);
    const { rows, messages } = await conn.query("select convert(varchar(10), 'a中') as v");
    expect(rows).toEqual([{ v: server === 'utf8' ? 'a中' : 'a?' }]);
    expect(messages).toEqual([]);
  });
});

describeIntegration('ASE’s single-byte tables, live (02 §5.4)', () => {
  // Charsets whose tables differ from the vendor ones iconv-lite has, or
  // are other charsets than its namesakes: each character of the upper
  // half (but the bytes ASE has none for) and some ASCII.
  const CHARSETS = ['cp1256', 'cp852', 'cp864', 'greek8', 'turkish8', 'mac_euro', 'kz1048'];
  const characters = (charset: string): string =>
    `abc ${[...(HIGH_HALVES.get(charset) ?? '')].filter((c) => c !== '\ufffd').join('')}`;

  it.each(CHARSETS)('%s: what the driver sends is what the server stores', async (charset) => {
    const conn = await connection(charset);
    expect(conn.charset).toBe(charset);
    const text = characters(charset);
    // univarchar holds any character, and reaches us as UTF-16 whatever
    // the session charset: what ASE made of the literal, exactly.
    const { rows } = await conn.query(
      `create table #u (u univarchar(300) null)
       insert #u values ('${text}')
       select u from #u`,
    );
    expect(rows).toEqual([{ u: text }]);
  });

  it.each(CHARSETS)('%s: what the server sends is what it holds', async (charset) => {
    const conn = await connection(charset);
    if ((await serverCharset(conn)) !== 'utf8') return; // only a utf8 server's varchar holds them all
    const text = characters(charset);
    const { rows } = await conn.query(
      `create table #v (v varchar(900) null)
       insert #v select convert(varchar(900), u) from (select convert(univarchar(300), '${text}') as u) t
       select v from #v`,
    );
    // The one character ASE reads from a byte but doesn't send back as it:
    // Ω (U+03A9), 0xBD in mac and mac_euro, which it sends as `?` (LIVE).
    expect(rows).toEqual([{ v: charset === 'mac_euro' ? text.replace('Ω', '?') : text }]);
  });

  it('a character the table lacks is refused, where the vendor table would send another', async () => {
    const conn = await connection('cp1256');
    // Microsoft's cp1256 has ک at 0x98; ASE reads 0x98 as U+0098 (LIVE).
    const error = await rejection(conn.query("select 'کتاب'"));
    expect(error.code).toBe('ECHARSET');
    expect(error.message).toBe("U+06A9 can't be sent in the session charset cp1256");
  });
});
