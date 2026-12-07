// Row formats and ROW framing against the live server (docs/protocol/03
// §5): column metadata from ROWFMT2, and responses with ORDERBY, COMPUTE
// and browse-mode tokens read to their end, with the session still in step
// afterwards. values.test.ts checks the decoded values.

import { afterEach, expect, it } from 'vitest';
import { resolveConfig } from '../../src/config.ts';
import type { Token } from '../../src/protocol/tokens/decoders.ts';
import type { RowFormatToken } from '../../src/protocol/tokens/rowfmt.ts';
import { openSession } from '../../src/session/open.ts';
import type { Session } from '../../src/session/session.ts';
import { type ColumnMetadata, columnMetadata } from '../../src/types/column-metadata.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;

const open: Session[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

/** A session, whose `runSql` gives the raw tokens (wire datatypes and all). */
async function session(): Promise<Session> {
  const s = await openSession(resolveConfig({ host, port, user, password, database }));
  open.push(s);
  return s;
}

async function tokens(s: Session, sql: string): Promise<readonly Token[]> {
  return (await s.runSql(sql)).tokens;
}

function isRowFormat(token: Token): token is RowFormatToken {
  return token.type === 'ROWFMT' || token.type === 'ROWFMT2';
}

function resultSets(response: readonly Token[]): ColumnMetadata[][] {
  return response.filter(isRowFormat).map((fmt) => fmt.columns.map(columnMetadata));
}

function count(response: readonly Token[], type: Token['type']): number {
  return response.filter((t) => t.type === type).length;
}

/** The session is still in step: a plain select reads back. */
async function expectInStep(s: Session): Promise<void> {
  const response = await tokens(s, 'select 42 as answer');
  expect(response.filter((t) => t.type === 'ROW')).toEqual([{ type: 'ROW', values: [42] }]);
}

describeIntegration('row formats', () => {
  it('give the catalog, schema and table of a real column (ROWFMT2)', async () => {
    const s = await session();
    const response = await tokens(s, 'select name, dbid from master..sysdatabases');
    expect(response.find(isRowFormat)?.type).toBe('ROWFMT2');
    const [columns] = resultSets(response);
    expect(columns).toEqual([
      expect.objectContaining({
        index: 0,
        name: 'name',
        type: 'varchar',
        userType: 18,
        nullable: false,
        hidden: false,
        catalog: 'master',
        schema: 'dbo',
        table: 'sysdatabases',
        baseColumn: 'name',
      }),
      expect.objectContaining({
        index: 1,
        name: 'dbid',
        type: 'smallint',
        catalog: 'master',
        schema: 'dbo',
        table: 'sysdatabases',
        baseColumn: 'dbid',
      }),
    ]);
    const done = response.at(-1);
    expect(done?.type === 'DONE' && done.count).toBe(count(response, 'ROW'));
    expect(count(response, 'ROW')).toBeGreaterThanOrEqual(4);
  });

  it('describe a table of most column types, and its rows read to the end', async () => {
    const s = await session();
    const response = await tokens(
      s,
      `create table #t (
         i int identity, ti tinyint null, bi bigint null, ubi unsigned bigint null, f float null,
         m money null, n numeric(20,4) null, dt datetime null, d date null, bdt bigdatetime null,
         c char(10) null, vc varchar(300) null, uvc univarchar(10) null, b varbinary(10) null,
         tx text null, im image null, ut unitext null, ts timestamp)
       insert #t (ti, bi, vc, uvc, tx, im, ut) values (1, 2, replicate('x', 300), 'é', 'a', 0x01, 'b')
       insert #t (ti) values (null)
       select * from #t order by i`,
    );
    const [columns] = resultSets(response);
    expect(columns?.map((c) => [c.name, c.type, c.nullable, c.identity])).toEqual([
      ['i', 'int', false, true],
      ['ti', 'tinyint', true, false],
      ['bi', 'bigint', true, false],
      ['ubi', 'unsigned bigint', true, false],
      ['f', 'float', true, false],
      ['m', 'money', true, false],
      ['n', 'numeric', true, false],
      ['dt', 'datetime', true, false],
      ['d', 'date', true, false],
      ['bdt', 'bigdatetime', true, false],
      ['c', 'char', true, false],
      ['vc', 'varchar', true, false],
      ['uvc', 'univarchar', true, false],
      ['b', 'varbinary', true, false],
      ['tx', 'text', true, false],
      ['im', 'image', true, false],
      ['ut', 'unitext', true, false],
      ['ts', 'varbinary', true, false],
    ]);
    expect(response.find((t) => t.type === 'ORDERBY')).toEqual({ type: 'ORDERBY', columns: [1] });
    const rows = response.flatMap((t) => (t.type === 'ROW' ? [t.values] : []));
    expect(rows).toHaveLength(2);
    // The client charset is utf8, so a varchar comes as LONGCHAR (02 §0.10).
    expect(rows[0]?.[11]).toBe('x'.repeat(300));
    // TEXT is text, IMAGE bytes, without their text pointers (02 §3.12).
    expect(rows[0]?.slice(14, 16)).toEqual(['a', Buffer.from([1])]);
    expect(rows[1]?.slice(1, 17).every((v) => v === null)).toBe(true);
    await expectInStep(s);
  });

  it('read COMPUTE rows with their ALTFMT', async () => {
    const s = await session();
    const response = await tokens(
      s,
      `select name, dbid from master..sysdatabases where dbid <= 2 order by dbid
       compute sum(dbid), max(dbid) compute count(dbid) by dbid`,
    );
    expect(count(response, 'ALTFMT')).toBe(2);
    const altRows = response.flatMap((t) => (t.type === 'ALTROW' ? [[t.id, t.values]] : []));
    expect(altRows).toEqual([
      [1, [1]],
      [1, [1]],
      [2, [3, 2]],
    ]);
    // The DONE count includes the compute rows (03 §5.3).
    const done = response.at(-1);
    expect(done?.type === 'DONE' && done.count).toBe(5);
    await expectInStep(s);
  });

  it('read browse mode: TABNAME, COLINFO and the hidden columns the server adds', async () => {
    const s = await session();
    const response = await tokens(
      s,
      `create table #b (id int primary key, v varchar(10) null, ts timestamp)
       insert #b (id, v) values (1, 'x')
       select v from #b for browse`,
    );
    expect(count(response, 'TABNAME')).toBe(1);
    const [columns = []] = resultSets(response);
    // ASE 16 adds the key `id` and the timestamp, ASE 15.7 the timestamp only (LIVE).
    expect(columns[0]).toMatchObject({ name: 'v', hidden: false });
    expect(columns.slice(1).every((c) => c.hidden)).toBe(true);
    expect(columns.at(-1)).toMatchObject({ name: 'ts', type: 'varbinary', hidden: true });
    const colInfo = response.find((t) => t.type === 'COLINFO');
    expect(colInfo?.type === 'COLINFO' && colInfo.columns.length).toBe(columns.length);
    const rows = response.flatMap((t) => (t.type === 'ROW' ? [t.values] : []));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveLength(columns.length);
    expect(rows[0]?.[0]).toBe('x');
    await expectInStep(s);
  });
});
