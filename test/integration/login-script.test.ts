// Login scripts (01 §6.4, #118): ASE runs one after the login response. A
// failing one sends a lone EED 1638 with no DONE, then closes; the connect
// fails with ELOGIN 1638. One that prints or selects adds nothing.

import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Connection, connect } from '../../src/connection.ts';
import { ServerError } from '../../src/errors.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, database, saPassword } = serverConfig;
const LOGIN = `lscript_${process.pid}`;
const LOGIN_PASSWORD = 'secret12';
const AS_LOGIN = { host, port, user: LOGIN, password: LOGIN_PASSWORD };
const RAISES = `lscript_raise_${process.pid}`;
const PRINTS = `lscript_print_${process.pid}`;

async function as<T>(
  options: { user: string; password: string; database?: string },
  run: (conn: Connection) => Promise<T>,
): Promise<T> {
  const conn = await connect({ host, port, ...options });
  try {
    return await run(conn);
  } finally {
    await conn.close();
  }
}

const asSa = <T>(run: (conn: Connection) => Promise<T>): Promise<T> =>
  as({ user: 'sa', password: saPassword, database }, run);

/** Sets `LOGIN`'s login script to `procedure`. */
const useScript = (procedure: string): Promise<unknown> =>
  asSa((sa) => sa.query(`exec sp_modifylogin '${LOGIN}', 'login script', '${procedure}'`));

async function cleanUp(): Promise<void> {
  // The login's connections are all closed by now: sp_droplogin leaves an
  // active login be, with a warning only (return status 1). Its user goes
  // first, its script next: ASE keeps a procedure a login names as one.
  await asSa(async (sa) => {
    const exists = await sa.query(`select 1 from master..syslogins where name = '${LOGIN}'`);
    if (exists.rows.length > 0) {
      await sa.query(`if user_id('${LOGIN}') is not null exec sp_dropuser '${LOGIN}'`);
      await sa.query(`exec sp_modifylogin '${LOGIN}', 'login script', null`);
      const dropped = await sa.query(`exec sp_droplogin '${LOGIN}'`);
      expect(dropped.returnStatus).toBe(0);
    }
    for (const proc of [RAISES, PRINTS]) {
      await sa.query(`if object_id('${proc}') is not null drop procedure ${proc}`);
    }
  });
}

describeIntegration('login scripts, live', () => {
  beforeAll(async () => {
    await cleanUp();
    // A login script is a dbo procedure in the login's default database.
    await asSa(async (sa) => {
      await sa.query(`create procedure ${RAISES} as raiserror 20001 'no entry'`);
      await sa.query(
        `create procedure ${PRINTS} as begin print 'from the login script' select 1 as x end`,
      );
      await sa.query(`exec sp_addlogin '${LOGIN}', '${LOGIN_PASSWORD}', @defdb = '${database}'`);
      await sa.query(`exec sp_adduser '${LOGIN}'`);
      await sa.query(`grant execute on ${RAISES} to ${LOGIN}`);
      await sa.query(`grant execute on ${PRINTS} to ${LOGIN}`);
    });
  });

  afterAll(cleanUp);

  it('a script that raises an error: ELOGIN 1638, the login messages attached, every time', async () => {
    await useScript(RAISES);
    // The 1638 comes with the login response, before the setup batch or
    // as its answer, as timing has it: try a few times.
    for (let i = 0; i < 10; i++) {
      const error = await connect(AS_LOGIN).then(
        async (conn) => {
          await conn.close();
          return undefined;
        },
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(ServerError);
      const { code, number, messages } = error as ServerError;
      expect({ code, number }).toEqual({ code: 'ELOGIN', number: 1638 });
      expect((error as ServerError).message).toMatch(/login script/);
      expect(messages.map((m) => m.number)).toEqual(expect.arrayContaining([5701, 1638]));
      expect(messages.at(-1)?.number).toBe(1638);
    }
  });

  it('a script that prints and selects: connects, and none of it shows', async () => {
    await useScript(PRINTS);
    await as({ user: LOGIN, password: LOGIN_PASSWORD }, async (conn) => {
      expect(conn.loginMessages.map((m) => m.message)).not.toContain('from the login script');
      expect((await conn.query('select 2 as y')).rows).toEqual([{ y: 2 }]);
    });
  });
});
