// Connections to scripted servers and to replayed captures, for the tests
// of conn.query() and conn.callProcedure() (docs/TESTING.md).

import { expect } from 'vitest';
import { type ConnectOptions, resolveConfig } from '../../src/config.ts';
import { Connection, connect } from '../../src/connection.ts';
import type { ByteOrder } from '../../src/protocol/bytes/byte-reader.ts';
import { type Capabilities, encodeCapabilityToken } from '../../src/protocol/capabilities.ts';
import { PacketType } from '../../src/protocol/packet.ts';
import { EnvChangeType } from '../../src/protocol/tokens/envchange.ts';
import { TokenCode } from '../../src/protocol/tokens/index.ts';
import { LoginStatus } from '../../src/protocol/tokens/loginack.ts';
import { openSession, type Session } from '../../src/session/session.ts';
import { type Capture, loadCapture } from './captures.ts';
import { type ClientMessage, FakeServer, serverMessage } from './fake-server.ts';
import { doneBytes, eedBytes, envChangeBytes, loginAckBytes } from './tokens.ts';

/**
 * The SQL of a LANGUAGE request, or `undefined` for any other message:
 * of a plain one (status 0) unless `withParams`, which takes one with
 * parameters (status 0x01) too.
 */
export function sqlOf(
  { payload }: ClientMessage | { payload: Buffer },
  order: ByteOrder = 'le',
  withParams = false,
): string | undefined {
  if (payload[0] !== TokenCode.LANGUAGE) return undefined;
  if (!(payload[5] === 0 || (withParams && payload[5] === 0x01))) return undefined;
  const length = order === 'le' ? payload.readUInt32LE(1) : payload.readUInt32BE(1);
  return payload.subarray(6, 5 + length).toString('utf8');
}

export interface ScriptedLogin {
  /** The server charset in the login's CHARSET ENVCHANGE (`utf8` from it); `null` for no ENVCHANGE. Default iso_1. */
  readonly serverCharset?: string | null;
  /** What the login's CAPABILITY token grants; none when left out. */
  readonly capabilities?: Capabilities;
}

/**
 * A server that logs in, answers the setup batch with a DONE and the
 * logout with a DONE and a close, and every other request as `answer`
 * says: tokens for one response, or `null` to keep quiet. `answer` gets
 * the text of a LANGUAGE request, with parameters or not.
 */
export function scripted(
  answer: (sql: string, message: ClientMessage) => Buffer[] | null,
  { serverCharset = 'iso_1', capabilities }: ScriptedLogin = {},
): FakeServer {
  return new FakeServer((message, index) => {
    if (message.type === PacketType.LOGIN) {
      return {
        packets: serverMessage([
          ...(serverCharset === null
            ? []
            : [envChangeBytes('le', EnvChangeType.CHARSET, 'utf8', serverCharset)]),
          envChangeBytes('le', EnvChangeType.DATABASE, 'master', 'master'),
          envChangeBytes('le', EnvChangeType.PACKET_SIZE, '2048'),
          loginAckBytes('le', LoginStatus.SUCCEED),
          ...(capabilities === undefined ? [] : [encodeCapabilityToken(capabilities, 'le')]),
          doneBytes('le', 0, 17),
        ]),
      };
    }
    if (message.payload[0] === TokenCode.LOGOUT) {
      return {
        packets: serverMessage([
          eedBytes('le', { number: 1, severity: 10, message: 'bye' }),
          doneBytes('le'),
        ]),
        close: true,
      };
    }
    if (index === 1) return { packets: serverMessage([doneBytes('le')]) };
    const tokens = answer(sqlOf(message, 'le', true) ?? '', message);
    return tokens === null ? undefined : { packets: serverMessage(tokens, 2048) };
  });
}

export function open(server: FakeServer, rowMode?: 'object' | 'array'): Promise<Connection> {
  return connect({ host: 'fake', user: 'u', socket: server.socket, ...(rowMode && { rowMode }) });
}

export async function rejection(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

/** The procedure a DBRPC or DBRPC2 request calls, or `undefined` for any other message. */
export function procedureOf(
  { payload }: ClientMessage | { payload: Buffer },
  order: ByteOrder = 'le',
): string | undefined {
  if (payload[0] === TokenCode.DBRPC)
    return payload.subarray(4, 4 + (payload[3] as number)).toString('latin1');
  if (payload[0] !== TokenCode.DBRPC2) return undefined;
  const length = order === 'le' ? payload.readUInt16LE(3) : payload.readUInt16BE(3);
  return payload.subarray(5, 5 + length).toString('latin1');
}

/** The driver's `@p1`, `@p2`... as jConnect names the same parameters: `@p0`, `@p1`... */
export function jConnectNames(sql: string): string {
  return sql.replace(/@p(\d+)/g, (_, n: string) => `@p${Number(n) - 1}`);
}

/**
 * A connection over `capture`'s login response, in its byte order. A
 * LANGUAGE request whose text matches one the client sent gets the
 * captured response to it, one with parameters when its text is the
 * client's but for jConnect's names (`@p0` for the driver's `@p1`); the
 * setup batch gets a DONE. A procedure call gets the captured response to
 * the client's first call of the same procedure.
 */
export async function replay(
  file: string,
  options: Partial<ConnectOptions> = {},
): Promise<{ conn: Connection; session: Session; capture: Capture; server: FakeServer }> {
  const capture = loadCapture(file);
  const order = capture.byteOrder;
  const { c2s, s2c } = capture.messages;
  const packets = (index: number): Buffer[] => (s2c[index]?.packets ?? []).map((p) => p.bytes);
  const server = new FakeServer((message, index) => {
    if (message.type === PacketType.LOGIN) return { packets: packets(0) };
    if (message.payload[0] === TokenCode.LOGOUT) {
      return { packets: serverMessage([doneBytes(order)]), close: true };
    }
    const procedure = procedureOf(message, order);
    if (procedure !== undefined) {
      const call = c2s.findIndex((m) => procedureOf(m, order) === procedure);
      if (call > 0) return { packets: packets(call) };
      throw new Error(`${file}: no captured response to a call of ${procedure}`);
    }
    let sql = sqlOf(message, order);
    let at = c2s.findIndex((m) => sql !== undefined && sqlOf(m, order) === sql);
    if (at === -1 && message.payload[5] === 0x01) {
      sql = jConnectNames(sqlOf(message, order, true) ?? '');
      at = c2s.findIndex((m) => m.payload[5] === 0x01 && sqlOf(m, order, true) === sql);
    }
    if (at > 0) return { packets: packets(at) };
    if (index === 1) return { packets: serverMessage([doneBytes(order)]) };
    throw new Error(`${file}: no captured response to ${JSON.stringify(sql)}`);
  });
  const config = resolveConfig({ host: 'fake', user: 'u', socket: server.socket, ...options });
  const session = await openSession({ ...config, byteOrder: order });
  return { conn: new Connection(session), session, capture, server };
}
