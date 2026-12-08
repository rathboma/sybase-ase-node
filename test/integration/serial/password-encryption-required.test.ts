// `net password encryption reqd` (docs/protocol/01 §7.3): set to 1 for the
// test and always back to what it was, so this runs alone (the
// integration-serial project), after every other integration test.

import { expect, it } from 'vitest';
import { type ConnectOptions, resolveConfig } from '../../../src/config.ts';
import { connect } from '../../../src/connection.ts';
import { ServerError } from '../../../src/errors.ts';
import { openSession } from '../../../src/session/open.ts';
import type { Session } from '../../../src/session/session.ts';
import { describeIntegration, serverConfig } from '../../helpers/server.ts';

const { host, port, user, password, saPassword } = serverConfig;
const AS_TEST_USER: ConnectOptions = { host, port, user, password };

const OPTION = 'net password encryption reqd';

async function setting(sa: Session): Promise<string> {
  const { messages } = await sa.runSql(
    `declare @v int select @v = value from master..sysconfigures where name = '${OPTION}' print '%1!', @v`,
  );
  return messages[0]?.message ?? '';
}

/** `sp_configure`, without the result set the driver can't read yet (M3). */
async function configure(sa: Session, value: string): Promise<void> {
  await sa.runSql(`set nodata on\nexec sp_configure '${OPTION}', ${value}\nset nodata off`);
}

describeIntegration(`${OPTION} = 1, live`, () => {
  it('encrypted logins work; a plaintext one fails with error 1640', async () => {
    const sa = await openSession(resolveConfig({ host, port, user: 'sa', password: saPassword }));
    const original = await setting(sa);
    expect(original).toMatch(/^\d$/);
    try {
      await configure(sa, '1');
      expect(await setting(sa)).toBe('1');

      for (const passwordEncryption of ['require', 'prefer'] as const) {
        const conn = await connect({ ...AS_TEST_USER, passwordEncryption });
        expect(conn.state).toBe('ready');
        await conn.close();
      }

      const error = await connect({ ...AS_TEST_USER, passwordEncryption: 'disable' }).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(ServerError);
      expect(error).toMatchObject({ code: 'ELOGIN', number: 1640 });
      expect((error as ServerError).messages.map((m) => m.number)).toContain(4002);
    } finally {
      await configure(sa, original);
      expect(await setting(sa)).toBe(original);
      await sa.close();
    }
  });
});
