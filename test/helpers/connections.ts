// Connections to scripted servers and to replayed captures, for the tests
// of conn.query() and conn.callProcedure() (docs/TESTING.md).

import { expect } from 'vitest';
import { type ConnectOptions, resolveConfig } from '../../src/config.ts';
import { Connection, connect } from '../../src/connection.ts';
import type { ByteOrder } from '../../src/protocol/bytes/byte-reader.ts';
import { type Capabilities, encodeCapabilityToken } from '../../src/protocol/capabilities.ts';
import { PacketType } from '../../src/protocol/packet.ts';
import { DoneStatus } from '../../src/protocol/tokens/done.ts';
import { EnvChangeType } from '../../src/protocol/tokens/envchange.ts';
import { TokenCode } from '../../src/protocol/tokens/index.ts';
import { LoginStatus } from '../../src/protocol/tokens/loginack.ts';
import { openSession } from '../../src/session/open.ts';
import type { Session } from '../../src/session/session.ts';
import { type Capture, loadCapture } from './captures.ts';
import { type ClientMessage, FakeServer, serverMessage } from './fake-server.ts';
import { splitDynamicRequest } from './params.ts';
import { doneBytes, eedBytes, envChangeBytes, loginAckBytes, optionInfoBytes } from './tokens.ts';

/**
 * The SQL of a LANGUAGE request, or `undefined` for any other message:
 * of a plain one (status 0) unless `withParams`, which takes one with
 * parameters (status 0x01) or a batch of them (0x05) too.
 */
export function sqlOf(
  { payload }: ClientMessage | { payload: Buffer },
  order: ByteOrder = 'le',
  withParams = false,
): string | undefined {
  if (payload[0] !== TokenCode.LANGUAGE) return undefined;
  if (!(payload[5] === 0 || (withParams && (payload[5] === 0x01 || payload[5] === 0x05)))) {
    return undefined;
  }
  const length = order === 'le' ? payload.readUInt32LE(1) : payload.readUInt32BE(1);
  return payload.subarray(6, 5 + length).toString('utf8');
}

export interface ScriptedLogin {
  /** The server charset in the login's CHARSET ENVCHANGE (`utf8` from it); `null` for no ENVCHANGE. Default iso_1. */
  readonly serverCharset?: string | null;
  /** What the login's CAPABILITY token grants; none when left out. */
  readonly capabilities?: Capabilities;
  /**
   * The answer to an attention: messages, each its tokens; none to keep
   * quiet. By default the acknowledgement, a DONE with ATTN (03 §8.1).
   */
  readonly attention?: () => Buffer[][];
  /**
   * The answer to the `n`th probe the client sent after a cancel (from 0),
   * `select @sybase_ase_node_sync_<N>`: messages, each its tokens. By
   * default one, with error 137 naming the variable ({@link syncAnswer}).
   */
  readonly probe?: (n: number, sql: string) => Buffer[][];
  /**
   * The answer to an OPTIONCMD LIST of `option`, which is a ping:
   * messages, each its tokens. By default one, with the option's INFO and
   * a DONE (03 §7.2).
   */
  readonly ping?: (option: number) => Buffer[][];
}

/** The variable a probe after a cancel selects, or `undefined` for any other SQL. */
export function syncVariable(sql: string | undefined): string | undefined {
  return /^select (@sybase_ase_node_sync_\d+)$/.exec(sql ?? '')?.[1];
}

/**
 * ASE's answer to a probe after a cancel (03 §8.4): error 137 for the
 * variable it selects, which was never declared, then DONE(ERROR).
 */
export function syncAnswer(sql: string, order: ByteOrder = 'le', doneStatus = 0): Buffer[] {
  const message = `Must declare variable '${syncVariable(sql)}'.`;
  return [
    eedBytes(order, { number: 137, severity: 15, message, line: 1 }),
    doneBytes(order, DoneStatus.ERROR | doneStatus),
  ];
}

/** The option an OPTIONCMD LIST request asks for, or `undefined` for any other message. */
export function listedOption({ payload }: ClientMessage | { payload: Buffer }): number | undefined {
  return payload[0] === TokenCode.OPTIONCMD && payload[3] === 3 ? payload[4] : undefined;
}

/** An attention: a header-only packet of type 6 (01 §10). */
export function isAttention(message: ClientMessage): boolean {
  return message.type === PacketType.ATTN && message.payload.length === 0;
}

/** The answer to an OPTIONCMD LIST of `option`: its INFO, then a DONE. */
export function optionInfo(option: number, order: ByteOrder = 'le', doneStatus = 0): Buffer[] {
  return [optionInfoBytes(order, option), doneBytes(order, doneStatus)];
}

/**
 * A server that logs in, answers the setup batch with a DONE and the
 * logout with a DONE and a close, an attention with its acknowledgement
 * and an OPTIONCMD LIST with the option's INFO (unless `options` say
 * otherwise), and every other request as `answer` says: tokens for one
 * response, or `null` to keep quiet. `answer` gets the text of a LANGUAGE
 * request, with parameters or not.
 */
export function scripted(
  answer: (sql: string, message: ClientMessage) => Buffer[] | null,
  { serverCharset = 'iso_1', capabilities, attention, probe, ping }: ScriptedLogin = {},
): FakeServer {
  let probes = 0;
  const messages = (each: Buffer[][]): { packets: Buffer[] } => ({
    packets: each.flatMap((tokens) => serverMessage(tokens, 2048)),
  });
  return new FakeServer((message, index) => {
    if (isAttention(message)) {
      return messages(attention?.() ?? [[doneBytes('le', DoneStatus.ATTN)]]);
    }
    const option = listedOption(message);
    if (option !== undefined) return messages(ping?.(option) ?? [optionInfo(option)]);
    const sync = sqlOf(message);
    if (syncVariable(sync) !== undefined) {
      return messages(probe?.(probes++, sync as string) ?? [syncAnswer(sync as string)]);
    }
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

/** {@link open}, with connect options. */
export function openWith(
  server: FakeServer,
  options: Partial<ConnectOptions>,
): Promise<Connection> {
  return connect({ host: 'fake', user: 'u', socket: server.socket, ...options });
}

const DYNAMIC_OPERATIONS: Readonly<Record<number, string>> = {
  1: 'PREPARE',
  2: 'EXEC',
  4: 'DEALLOC',
};

/**
 * What the client sent after the login and the setup batch, in order:
 * `ATTN` for an attention, `SYNC <n>` for the probe numbered n after a
 * cancel, `LIST <option>` for an OPTIONCMD LIST, `LOGOUT`, the SQL of a
 * LANGUAGE request, `exec <procedure>` for a call, `PREPARE <id>`,
 * `EXEC <id>` and `DEALLOC <id>` for dynamic requests.
 */
export function sent(server: FakeServer): string[] {
  return server.received.slice(2).map((message) => {
    if (isAttention(message)) return 'ATTN';
    const option = listedOption(message);
    if (option !== undefined) return `LIST ${option}`;
    if (message.payload[0] === TokenCode.LOGOUT) return 'LOGOUT';
    const procedure = procedureOf(message);
    if (procedure !== undefined) return `exec ${procedure}`;
    const dynamic = splitDynamicRequest(message.payload, 'le');
    if (dynamic !== undefined) {
      const what = DYNAMIC_OPERATIONS[dynamic.operation] ?? `DYNAMIC ${dynamic.operation}`;
      return `${what} ${dynamic.id}`;
    }
    const sql = sqlOf(message, 'le', true);
    const variable = syncVariable(sql);
    if (variable !== undefined) return `SYNC ${variable.slice(variable.lastIndexOf('_') + 1)}`;
    return sql ?? '?';
  });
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
 * client's but for jConnect's names (`@p0` for the driver's `@p1`), a
 * batch (status 0x05) when its bytes are the client's; the
 * setup batch gets a DONE. A procedure call gets the captured response to
 * the client's first call of the same procedure.
 *
 * A request the capture's client cancelled gets no answer until the
 * driver's attention arrives, then the captured one (the acknowledgement).
 * An encrypted login's password exchange gets the captured answer
 * (pass a `password`). The driver's probe after a cancel and its ping (an OPTIONCMD LIST),
 * which the captures' clients never sent, get what ASE answers them.
 */
export async function replay(
  file: string,
  options: Partial<ConnectOptions> = {},
): Promise<{ conn: Connection; session: Session; capture: Capture; server: FakeServer }> {
  const capture = loadCapture(file);
  const order = capture.byteOrder;
  const { c2s, s2c } = capture.messages;
  // The response to the client's message `index`: an attention is a
  // message with no response of its own.
  const packets = (index: number): Buffer[] => {
    const attentions = c2s.slice(0, index).filter((m) => m.type === PacketType.ATTN).length;
    return (s2c[index - attentions]?.packets ?? []).map((p) => p.bytes);
  };
  /** Held until the attention: the response to a request the capture's client cancelled. */
  let cancelled: Buffer[] | undefined;
  /** The dynamic requests received so far, by operation. */
  const dynamics = new Map<number, number>();
  /** The client's replies in the login's password exchange so far: the setup batch comes after them. */
  let exchanged = 0;
  const server = new FakeServer((message, index) => {
    if (message.type === PacketType.LOGIN) return { packets: packets(0) };
    if (message.payload[0] === TokenCode.MSG) {
      // The password exchange of an encrypted login (01 §7.2): the captured answer to it.
      exchanged += 1;
      const reply = c2s.findIndex((m, i) => i > 0 && m.payload[0] === TokenCode.MSG);
      if (reply > 0) return { packets: packets(reply) };
      throw new Error(`${file}: no captured password exchange`);
    }
    if (isAttention(message)) {
      if (cancelled === undefined) throw new Error(`${file}: an attention with nothing to cancel`);
      const held = cancelled;
      cancelled = undefined;
      return { packets: held };
    }
    const option = listedOption(message);
    if (option !== undefined) return { packets: serverMessage(optionInfo(option, order)) };
    if (message.payload[0] === TokenCode.LOGOUT) {
      return { packets: serverMessage([doneBytes(order)]), close: true };
    }
    const dynamic = splitDynamicRequest(message.payload, order);
    if (dynamic !== undefined) {
      // The nth request of an operation (PREPARE, EXEC, DEALLOC) gets the
      // response to the capture's nth of it, whatever the ids.
      const nth = dynamics.get(dynamic.operation) ?? 0;
      dynamics.set(dynamic.operation, nth + 1);
      const theirs = c2s
        .map((m, at) => [splitDynamicRequest(m.payload, order)?.operation, at] as const)
        .filter(([operation]) => operation === dynamic.operation);
      const at = theirs[nth]?.[1];
      if (at !== undefined) return { packets: packets(at) };
      throw new Error(
        `${file}: no captured response to dynamic request ${nth} of type ${dynamic.operation}`,
      );
    }
    const procedure = procedureOf(message, order);
    if (procedure !== undefined) {
      const call = c2s.findIndex((m) => procedureOf(m, order) === procedure);
      if (call > 0) return { packets: packets(call) };
      throw new Error(`${file}: no captured response to a call of ${procedure}`);
    }
    if (message.payload[0] === TokenCode.LANGUAGE && message.payload[5] === 0x05) {
      // A batch (executeMany): the captured response to the same bytes.
      const batch = c2s.findIndex((m) => m.payload.equals(message.payload));
      if (batch > 0) return { packets: packets(batch) };
      throw new Error(`${file}: no captured batch with the same bytes`);
    }
    let sql = sqlOf(message, order);
    if (syncVariable(sql) !== undefined) {
      return { packets: serverMessage(syncAnswer(sql as string, order)) };
    }
    let at = c2s.findIndex((m) => sql !== undefined && sqlOf(m, order) === sql);
    if (at === -1 && message.payload[5] === 0x01) {
      sql = jConnectNames(sqlOf(message, order, true) ?? '');
      at = c2s.findIndex((m) => m.payload[5] === 0x01 && sqlOf(m, order, true) === sql);
    }
    if (at > 0 && c2s[at + 1]?.type === PacketType.ATTN) {
      cancelled = packets(at);
      return undefined;
    }
    if (at > 0) return { packets: packets(at) };
    if (index === 1 + exchanged) return { packets: serverMessage([doneBytes(order)]) };
    throw new Error(`${file}: no captured response to ${JSON.stringify(sql)}`);
  });
  const config = resolveConfig({ host: 'fake', user: 'u', socket: server.socket, ...options });
  const session = await openSession({ ...config, byteOrder: order });
  return { conn: new Connection(session), session, capture, server };
}
