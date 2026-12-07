// Password expiry (01 §7.4): a login whose password expires soon gets EED
// 4023, which only `loginMessages` shows (#89); one whose password has
// expired gets 4022, and must change it before anything else runs (#88).
// Backdating `pwdate` takes `allow updates to system tables`, a
// server-wide option, so this runs alone (the integration-serial project)
// and always turns it off again.

import { afterEach, expect, it } from 'vitest';
import { type Connection, connect } from '../../../src/connection.ts';
import { ServerError } from '../../../src/errors.ts';
import { describeIntegration, serverConfig } from '../../helpers/server.ts';

const { host, port, saPassword } = serverConfig;
const USER = `exp_${process.pid}`;
const PASSWORD = 'secret12';
const AS_USER = { host, port, user: USER, password: PASSWORD };

/** A new login `USER`, its password set `daysOld` days ago, with a 5-day expiration. */
async function loginAged(daysOld: number): Promise<void> {
  const sa = await connect({ host, port, user: 'sa', password: saPassword });
  try {
    await sa.query(dropLogin());
    await sa.query(`exec sp_addlogin '${USER}', '${PASSWORD}'`);
    await sa.query(`exec sp_modifylogin '${USER}', 'passwd expiration', '5'`);
    await sa.query(`sp_configure 'allow updates to system tables', 1`);
    try {
      await sa.query(
        `update master..syslogins set pwdate = dateadd(dd, -${daysOld}, getdate()) where name = '${USER}'`,
      );
    } finally {
      await sa.query(`sp_configure 'allow updates to system tables', 0`);
    }
  } finally {
    await sa.close();
  }
}

function dropLogin(): string {
  return `if exists (select 1 from master..syslogins where name = '${USER}') exec sp_droplogin '${USER}'`;
}

async function failure(promise: Promise<Connection>): Promise<unknown> {
  return promise.then(
    async (conn) => {
      await conn.close();
      return undefined;
    },
    (thrown: unknown) => thrown,
  );
}

afterEach(async () => {
  const sa = await connect({ host, port, user: 'sa', password: saPassword });
  await sa.query(dropLogin());
  await sa.close();
});

describeIntegration('password expiry, live', () => {
  it('expires soon: connects, with 4023 in loginMessages', async () => {
    await loginAged(4);
    const conn = await connect(AS_USER);
    try {
      const warning = conn.loginMessages.find((m) => m.number === 4023);
      expect(warning?.message).toMatch(/password will expire/i);
      expect(conn.loginMessages.map((m) => m.number)).toContain(5701);
    } finally {
      await conn.close();
    }
  });

  it('expired: ELOGIN 4022, not the setup batch’s 7742', async () => {
    await loginAged(10);
    const error = await failure(connect(AS_USER));
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ code: 'ELOGIN', number: 4022 });
  });

  it('expired, with newPassword: changes it and connects; then only the new one works', async () => {
    await loginAged(10);
    const newPassword = "n'ew_pw99";
    const conn = await connect({ ...AS_USER, newPassword, session: { init: "print 'set up'" } });
    try {
      expect(conn.state).toBe('ready');
      expect(conn.loginMessages.at(-1)?.message).toBe('set up');
      expect((await conn.query('select suser_name() n')).rows[0]).toEqual({ n: USER });
    } finally {
      await conn.close();
    }
    const again = await connect({ ...AS_USER, password: newPassword });
    expect(again.loginMessages.some((m) => m.number === 4022)).toBe(false);
    await again.close();
    expect(await failure(connect(AS_USER))).toMatchObject({ code: 'ELOGIN', number: 4002 });
  });

  it('expired, with a newPassword the server refuses (too short): its error, no password in it', async () => {
    await loginAged(10);
    const error = await failure(connect({ ...AS_USER, newPassword: 'x' }));
    expect(error).toBeInstanceOf(ServerError);
    expect(String((error as Error).message)).not.toContain(PASSWORD);
  });
});
