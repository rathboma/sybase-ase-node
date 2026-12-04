// Table paging against the live server: what a client such as a SQL GUI can
// use to fetch "page N" of a table on each ASE version.
//
// - `select ... rows limit n offset m` exists from ASE 16.0 SP02 PL05 (SAP
//   CR 792416). Earlier servers (15.7, 16.0 SP02 PL02) reject it with
//   syntax error 156.
// - The portable fallback is `select top <offset+limit> ... order by ...`
//   with the number inlined (top takes no variable), skipping the first
//   `offset` rows on the client.
// - `set rowcount` with a keyset predicate also works everywhere, but it is
//   session state that outlives the batch.
// - row_number() over (...) doesn't exist on any of them.

import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Connection, connect } from '../../src/connection.ts';
import { ServerError } from '../../src/errors.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;

let conn: Connection;
let version: string;

/** True for servers that have `rows limit ... offset ...`: 16.0 SP02 PL05 and later. */
function hasRowsLimit(atVersion: string): boolean {
  const match = /Enterprise\/(\d+)\.(\d+)(?:\.\d+)?(?: SP(\d+))?(?: PL(\d+))?/.exec(atVersion);
  if (!match) return false;
  const [major, minor, sp, pl] = match.slice(1).map((part) => Number(part ?? 0)) as [
    number,
    number,
    number,
    number,
  ];
  if (major !== 16) return major > 16;
  if (minor > 0) return true;
  return sp > 2 || (sp === 2 && pl >= 5);
}

async function serverError(promise: Promise<unknown>): Promise<ServerError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ServerError);
  return error as ServerError;
}

async function ids(sql: string): Promise<number[]> {
  const result = await conn.query<{ id: number }>(sql);
  return result.rows.map((row) => row.id);
}

describeIntegration('table paging', () => {
  beforeAll(async () => {
    conn = await connect({ host, port, user, password, database });
    version = (await conn.query<{ v: string }>('select @@version as v')).rows[0]?.v ?? '';
    // A temp table: no create rights needed, so this runs as any login.
    await conn.query('create table #pg (id int not null primary key, name varchar(20) not null)');
    await conn.query(
      "declare @i int select @i = 1 while @i <= 50 begin insert #pg values (@i, 'n' + right('0' + convert(varchar, 51 - @i), 2)) select @i = @i + 1 end",
    );
  });

  afterAll(async () => {
    await conn?.close();
  });

  it('rows limit/offset: works from 16.0 SP02 PL05, syntax error 156 before', async () => {
    const sql = 'select id from #pg order by id rows limit 3 offset 10';
    if (hasRowsLimit(version)) {
      expect(await ids(sql)).toEqual([11, 12, 13]);
    } else {
      const error = await serverError(conn.query(sql));
      expect(error.number).toBe(156);
    }
  });

  it('top <offset+limit>, skipping offset rows on the client, gives the same page everywhere', async () => {
    const offset = 10;
    const limit = 3;
    const all = await ids(`select top ${offset + limit} id from #pg order by name`);
    expect(all.slice(offset)).toEqual([40, 39, 38]);
    if (hasRowsLimit(version)) {
      expect(await ids('select id from #pg order by name rows limit 3 offset 10')).toEqual(
        all.slice(offset),
      );
    }
  });

  it('top takes only a literal, and no top in a derived table with order by', async () => {
    expect(
      (
        await serverError(
          conn.query('declare @n int select @n = 3 select top @n id from #pg order by id'),
        )
      ).number,
    ).toBe(102);
    expect(
      (await serverError(conn.query('select * from (select top 13 id from #pg order by id) x')))
        .number,
    ).toBe(154);
  });

  it('set rowcount with a keyset predicate pages by key, and lasts until reset', async () => {
    expect(await ids('set rowcount 3 select id from #pg where id > 10 order by id')).toEqual([
      11, 12, 13,
    ]);
    // Still in force in the next batch: callers must reset it.
    expect(await ids('select id from #pg order by id')).toEqual([1, 2, 3]);
    await conn.query('set rowcount 0');
    expect(await ids('select id from #pg order by id')).toHaveLength(50);
  });

  it('row_number() over (...) is not supported', async () => {
    const error = await serverError(
      conn.query('select id, row_number() over (order by id) as rn from #pg'),
    );
    expect(error.number).toBe(156);
  });
});
