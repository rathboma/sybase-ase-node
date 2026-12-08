// `sybase-ase-node/debug`: records a connection's packets, from its `debug`
// hook, in the JSON Lines format tools/capture-proxy.mjs writes, so
// tools/capture-dump.mjs, tools/capture-to-pcap.mjs and the test helpers
// read our own traffic as they read jConnect's.

/**
 * Records a connection's traffic as a capture file: {@link captureTraffic}.
 *
 * @module sybase-ase-node/debug
 */

import { createWriteStream } from 'node:fs';
import type { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { DebugHook } from './diagnostics.ts';

export type {
  DebugEvent,
  DebugHook,
  DebugToken,
  PacketEvent,
  SkippedDebugToken,
  StateEvent,
  TokenEvent,
} from './diagnostics.ts';

/**
 * One packet as tools/capture-proxy.mjs records it, a line of the file:
 * `{"conn":1,"dir":"c2s","seq":0,"t":0,"type":2,"status":0,"len":512,"hex":"0200..."}`.
 */
export interface CaptureRecord {
  /** The connection's number in the file, from 1. */
  readonly conn: number;
  readonly dir: 'c2s' | 's2c';
  /** The packet's number within its connection and direction, from 0. */
  readonly seq: number;
  /** Milliseconds since the connection's first packet. */
  readonly t: number;
  readonly type: number;
  readonly status: number;
  /** The whole packet's length, header included. */
  readonly len: number;
  /** The whole packet, header included. */
  readonly hex: string;
}

export interface TrafficCapture {
  /**
   * A `debug` hook that records one connection: pass a new one to each
   * `connect()`, so concurrent connections get numbers of their own. Once
   * its connection closes, a hook's next packet starts the next number:
   * the second login `passwordEncryption: 'prefer'` makes to a server too
   * old to encrypt the password is a connection of its own.
   */
  hook(): DebugHook;
  /**
   * Stops recording and, for a file it opened, closes it: resolves once
   * every record is written, rejects if writing failed. A stream passed in
   * is left open.
   */
  close(): Promise<void>;
}

/**
 * Records packets as tools/capture-proxy.mjs does: to the file at `path`
 * (replaced if it exists), or to a writable stream.
 *
 * ```ts
 * const capture = captureTraffic('select1.jsonl');
 * const conn = await connect({ ...options, debug: capture.hook() });
 * await conn.query('select 1');
 * await conn.close();
 * await capture.close();
 * // node tools/capture-dump.mjs select1.jsonl
 * ```
 *
 * The login is recorded too, with its password when that goes in clear,
 * and so is an expired password's change (`newPassword`), both passwords
 * in clear: keep recordings private.
 */
export function captureTraffic(destination: string | Writable): TrafficCapture {
  const owned = typeof destination === 'string';
  const out = owned ? createWriteStream(destination) : destination;
  let failure: Error | undefined;
  // A write error mustn't crash the process: close() reports it.
  const onError = (error: Error): void => {
    failure ??= error;
  };
  out.on('error', onError);
  let connections = 0;
  let stopped = false;

  const write = (record: CaptureRecord): void => {
    if (failure === undefined) out.write(`${JSON.stringify(record)}\n`);
  };

  return {
    hook(): DebugHook {
      let conn: number | undefined;
      let start = 0;
      const seq = { c2s: 0, s2c: 0 };
      return (event) => {
        if (event.kind === 'state' && event.to === 'closed') conn = undefined;
        if (event.kind !== 'packet' || stopped) return;
        if (conn === undefined) {
          conn = ++connections;
          start = Date.now();
          seq.c2s = 0;
          seq.s2c = 0;
        }
        const { dir, bytes } = event;
        write({
          conn,
          dir,
          seq: seq[dir]++,
          t: Date.now() - start,
          type: bytes[0] ?? 0,
          status: bytes[1] ?? 0,
          len: bytes.length,
          hex: bytes.toString('hex'),
        });
      };
    },

    async close(): Promise<void> {
      if (!stopped) {
        stopped = true;
        if (owned) {
          out.end();
          await finished(out).catch(onError);
        }
        out.off('error', onError);
      }
      if (failure !== undefined) throw failure;
    },
  };
}
