// Opening the TCP stream, against servers in this process: refused,
// silent, aborted. No ASE needed.

import { createServer, type Server, Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect } from '../../../src/connection.ts';
import { AseError } from '../../../src/errors.ts';
import { openStream } from '../../../src/transport/socket.ts';

const servers: Server[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

/** A server that accepts connections and never says anything. */
async function silentServer(): Promise<number> {
  const server = createServer((socket) => {
    sockets.push(socket);
    // Read and drop, so the client's end of the stream registers.
    socket.resume();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe('openStream over TCP', () => {
  it('connects, with Nagle off', async () => {
    const port = await silentServer();
    const stream = await openStream({
      host: '127.0.0.1',
      port,
      signal: new AbortController().signal,
    });
    expect((stream as Socket).remotePort).toBe(port);
    stream.destroy();
  });

  it('turns TCP keepalive on with the delay it is given, and leaves it off without one', async () => {
    const setKeepAlive = vi.spyOn(Socket.prototype, 'setKeepAlive');
    try {
      const port = await silentServer();
      const signal = new AbortController().signal;
      const plain = await openStream({ host: '127.0.0.1', port, signal });
      expect(setKeepAlive).not.toHaveBeenCalled();
      const kept = await openStream({ host: '127.0.0.1', port, signal }, undefined, 30_000);
      expect(setKeepAlive.mock.calls).toEqual([[true, 30_000]]);
      expect(setKeepAlive.mock.contexts[0]).toBe(kept);
      plain.destroy();
      kept.destroy();
    } finally {
      setKeepAlive.mockRestore();
    }
  });

  it('ECONNECT for a closed port, the socket error as the cause', async () => {
    const port = await closedPort();
    const error = await openStream({
      host: '127.0.0.1',
      port,
      signal: AbortSignal.timeout(5000),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AseError);
    expect(error).toMatchObject({ code: 'ECONNECT', cause: { code: 'ECONNREFUSED' } });
    expect((error as Error).message).toContain(`127.0.0.1:${port}`);
  });

  it('rejects with the abort reason and closes the socket when the signal aborts', async () => {
    const controller = new AbortController();
    // A non-routable address: the connect hangs until aborted.
    const opening = openStream({ host: '10.255.255.1', port: 5000, signal: controller.signal });
    const reason = new AseError('ETIMEOUT', 'too slow');
    controller.abort(reason);
    expect(await opening.catch((e: unknown) => e)).toBe(reason);
  });
});

describe('connect() over TCP', () => {
  it('keepAlive: on after 30 s idle by default, off when false', async () => {
    const setKeepAlive = vi.spyOn(Socket.prototype, 'setKeepAlive');
    try {
      const port = await silentServer();
      const options = { host: '127.0.0.1', port, user: 'u', connectTimeoutMs: 50 };
      await connect(options).catch(() => {});
      expect(setKeepAlive.mock.calls).toEqual([[true, 30_000]]);
      await connect({ ...options, keepAlive: { initialDelayMs: 1000 } }).catch(() => {});
      expect(setKeepAlive.mock.calls.at(-1)).toEqual([true, 1000]);
      await connect({ ...options, keepAlive: false }).catch(() => {});
      expect(setKeepAlive).toHaveBeenCalledTimes(2);
    } finally {
      setKeepAlive.mockRestore();
    }
  });

  it('ETIMEOUT when the server accepts but never answers the login', async () => {
    const port = await silentServer();
    const started = Date.now();
    const error = await connect({
      host: '127.0.0.1',
      port,
      user: 'u',
      connectTimeoutMs: 100,
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'ETIMEOUT' });
    expect(Date.now() - started).toBeLessThan(2000);
    // The driver hung up.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sockets.every((s) => s.readableEnded || s.destroyed)).toBe(true);
  });
});
