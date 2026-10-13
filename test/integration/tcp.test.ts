import { connect } from 'node:net';
import { expect, it } from 'vitest';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

describeIntegration('test server', () => {
  it('accepts a TCP connection, which then closes cleanly', async () => {
    const { host, port } = serverConfig;
    const socket = connect({ host, port });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      expect(socket.remotePort).toBe(port);

      const closed = new Promise<boolean>((resolve) => socket.once('close', resolve));
      socket.end();
      expect(await closed).toBe(false); // no transmission error
    } finally {
      socket.destroy();
    }
  });
});
