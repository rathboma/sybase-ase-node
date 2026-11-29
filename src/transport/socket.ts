// Opening the byte stream to the server: a TCP connection, or whatever the
// caller's `socket` hook returns (an SSH tunnel, say), then TLS over it when
// asked for. ASE speaks TLS from the first byte, so it is one more layer of
// the stream (docs/protocol/01 §8).

import { type Socket, connect as tcpConnect } from 'node:net';
import type { Duplex } from 'node:stream';
import type { ConnectionOptions } from 'node:tls';
import { AseError, isAseError } from '../errors.ts';
import { startTls } from './tls.ts';

export interface SocketOptions {
  readonly host: string;
  readonly port: number;
  /** Aborts when the connect times out or the caller gives up: stop, and release what you opened. */
  readonly signal: AbortSignal;
}

/**
 * Opens the stream the session runs over, in place of a TCP connection.
 * Resolve with a connected binary `Duplex` (`net.Socket`, an SSH channel...),
 * or reject; a rejection that isn't an `AseError` becomes `ECONNECT`. With
 * the `tls` option, TLS runs over it.
 */
export type SocketFactory = (options: SocketOptions) => Promise<Duplex>;

/**
 * Opens the stream: with `factory` if given, else a TCP connection with
 * Nagle off (requests are whole messages written at once) and, when
 * `keepAliveDelayMs` is given, TCP keepalive probes after that long idle.
 * Then, with `tls`, a TLS handshake over it (`startTls`). Rejects with
 * `ECONNECT`, `ETLS`, or `signal.reason` once the signal aborts; a stream
 * that opens after that is destroyed.
 */
export async function openStream(
  options: SocketOptions,
  factory?: SocketFactory,
  keepAliveDelayMs?: number,
  tls?: ConnectionOptions,
): Promise<Duplex> {
  const stream = await openPlain(options, factory, keepAliveDelayMs);
  if (tls === undefined) return stream;
  // A packet per TLS record (01 §8.2) with Nagle on waits for the server's
  // delayed ACK, some 40 ms a request. The driver's own socket has it off;
  // so does a socket from the hook, when it is one.
  if (factory !== undefined) (stream as Partial<Socket>).setNoDelay?.(true);
  return await startTls(stream, tls, options);
}

async function openPlain(
  options: SocketOptions,
  factory: SocketFactory | undefined,
  keepAliveDelayMs: number | undefined,
): Promise<Duplex> {
  const { host, port, signal } = options;
  signal.throwIfAborted();
  if (factory === undefined) return await openTcp(options, keepAliveDelayMs);
  let stream: Duplex;
  try {
    stream = await untilAborted(factory(options), signal, (late) => late.destroy());
  } catch (error) {
    if (signal.aborted || isAseError(error)) throw error;
    throw new AseError(
      'ECONNECT',
      `the socket hook failed for ${host}:${port}: ${describe(error)}`,
      {
        cause: error,
      },
    );
  }
  if (stream.destroyed) {
    throw new AseError('ECONNECT', `the socket hook returned a closed stream for ${host}:${port}`);
  }
  return stream;
}

function openTcp(
  { host, port, signal }: SocketOptions,
  keepAliveDelayMs: number | undefined,
): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const socket = tcpConnect({ host, port });
    const settle = (): void => {
      signal.removeEventListener('abort', onAbort);
      socket.off('connect', onConnect);
      socket.off('error', onError);
    };
    const onConnect = (): void => {
      settle();
      socket.setNoDelay(true);
      if (keepAliveDelayMs !== undefined) socket.setKeepAlive(true, keepAliveDelayMs);
      resolve(socket);
    };
    const onError = (error: Error): void => {
      settle();
      socket.destroy();
      reject(
        new AseError('ECONNECT', `can't connect to ${host}:${port}: ${error.message}`, {
          cause: error,
        }),
      );
    };
    const onAbort = (): void => {
      settle();
      socket.destroy();
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

/**
 * `promise`, unless `signal` aborts first: then rejects with its reason, and
 * hands a value that arrives later to `discard`.
 */
function untilAborted<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  discard: (late: T) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) discard(value);
        else resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
