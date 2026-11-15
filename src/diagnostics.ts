// Observability (ARCHITECTURE "Public API"): the events of the `debug`
// connect option, and the diagnostics_channel tracing of queries for APM
// tools. Both cost one check per event when nobody listens.

import { type TracingChannel, tracingChannel } from 'node:diagnostics_channel';
import type { Connection } from './connection.ts';
import type { QueryResult } from './result.ts';
import type { SessionState } from './session/session.ts';

/** A packet as it crossed the wire. */
export interface PacketEvent {
  readonly kind: 'packet';
  /** `c2s` for a packet the driver sent, `s2c` for one the server sent. */
  readonly dir: 'c2s' | 's2c';
  /**
   * The whole packet, its 8-byte header included. It may share memory with
   * the driver's buffers: copy it to keep it, and don't modify it.
   */
  readonly bytes: Buffer;
}

/**
 * A token from the server, as the driver decoded it: `type` names it
 * (`LOGINACK`, `ROWFMT2`, `ROW`, `DONE`...), and the other fields are the
 * decoder's, which may change in any release. A token the driver has no
 * decoder for, and so skips, comes as `{ type, skipped: true, code, length }`.
 */
export interface DebugToken {
  readonly type: string;
}

/** A token the driver skipped for want of a decoder. */
export interface SkippedDebugToken extends DebugToken {
  readonly skipped: true;
  readonly code: number;
  /** The body's length: what followed the token byte and its length prefix. */
  readonly length: number;
}

/** A token from the server, after the packet event of the packet that completed it. */
export interface TokenEvent {
  readonly kind: 'token';
  readonly token: DebugToken;
}

/**
 * The session moved from one state to another: `loggingIn` until the login
 * and setup batch are done, `ready` and `busy` in turn while requests run,
 * `cancelling` while one is being cancelled on the server, `closing`
 * during the logout, then `closed`.
 */
export interface StateEvent {
  readonly kind: 'state';
  readonly from: SessionState;
  readonly to: SessionState;
}

export type DebugEvent = PacketEvent | TokenEvent | StateEvent;

/**
 * Hears every packet, token and state change of a connection as it
 * happens: the `debug` connect option.
 */
export type DebugHook = (event: DebugEvent) => void;

/**
 * Hands `event` to `hook`. The driver doesn't depend on the hook: what it
 * throws is rethrown on its own, as an uncaught exception, as
 * diagnostics_channel does with a subscriber's error.
 */
export function emitDebug(hook: DebugHook, event: DebugEvent): void {
  try {
    hook(event);
  } catch (error) {
    process.nextTick(() => {
      throw error;
    });
  }
}

/** The name of the tracing channel for queries: `tracing:sybase-ase-node:query:start` and so on. */
export const QUERY_CHANNEL = 'sybase-ase-node:query';

/**
 * What the `sybase-ase-node:query` tracing channel publishes for each
 * `conn.query()`. One object per query, passed to every event of its
 * trace: diagnostics_channel adds `result` before `asyncStart` when the
 * query resolves, and `error` before `error` when it rejects.
 */
export interface QueryTraceContext {
  /** The SQL, as given; for a procedure call, `exec <procedure>`. */
  readonly sql: string;
  /** For a procedure call (`callProcedure()`): the procedure, as given. */
  readonly procedure?: string;
  readonly connection: Connection;
  /** The server's host, as given to `connect()`. */
  readonly host: string;
  readonly port: number;
  /** The login name. */
  readonly user: string;
  /** The current database when the query was issued. */
  readonly database: string;
  /** The server process id of the session. */
  readonly spid: number;
  result?: QueryResult<unknown>;
  error?: unknown;
}

export const queryChannel: TracingChannel<unknown, QueryTraceContext> =
  tracingChannel(QUERY_CHANNEL);
