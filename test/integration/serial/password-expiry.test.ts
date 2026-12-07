// A login whose password expires soon (#89): ASE says so with EED 4023
// during the login, which only `loginMessages` shows. Backdating `pwdate`
// takes `allow updates to system tables`, a server-wide option, so this
// runs alone (the integration-serial project) and always turns it off.

import { expect, it } from 'vitest';
import { connect } from '../../../src/connection.ts';
import { describeIntegration, serverConfig } from '../../helpers/server.ts';

const { host, port, saPassword } = serverConfig;
const USER = `exp_${process.pid}`;
const PASSWORD = 'secret12';

describeIntegration('a password that expires soon, live', () => {
  it('connects, with 4023 in loginMessages', async () => {
    const sa = await connect({ host, port, user: 'sa', password: saPassword });
    const drop = `if exists (select 1 from master..syslogins where name = '${USER}') exec sp_droplogin '${USER}'`;
    try {
      await sa.query(drop);
      await sa.query(`exec sp_addlogin '${USER}', '${PASSWORD}'`);
      await sa.query(`exec sp_modifylogin '${USER}', 'passwd expiration', '5'`);
      await sa.query(`sp_configure 'allow updates to system tables', 1`);
      try {
        await sa.query(
          `update master..syslogins set pwdate = dateadd(dd, -4, getdate()) where name = '${USER}'`,
        );
      } finally {
        await sa.query(`sp_configure 'allow updates to system tables', 0`);
      }

      const conn = await connect({ host, port, user: USER, password: PASSWORD });
      try {
        const warning = conn.loginMessages.find((m) => m.number === 4023);
        expect(warning?.message).toMatch(/password will expire/i);
        expect(conn.loginMessages.map((m) => m.number)).toContain(5701);
      } finally {
        await conn.close();
      }
    } finally {
      await sa.query(drop);
      await sa.close();
    }
  });
});
