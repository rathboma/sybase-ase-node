// `conn.prepare()` and the PreparedStatement it resolves with
// (docs/protocol/03 §4, D48): against a scripted server, and against
// jConnect's and jTDS's prepared inserts replayed from the `dml` captures.

import { describe, expect, it } from 'vitest';
import { AseError } from '../../src/errors.ts';
import type { ByteOrder } from '../../src/protocol/bytes/byte-reader.ts';
import { CANONICAL_CAPABILITIES, RequestCapability } from '../../src/protocol/capabilities.ts';
import {
  DynamicOperation,
  DynamicStatus,
  encodeDynamicDealloc,
  encodeDynamicPrepare,
} from '../../src/protocol/requests/dynamic.ts';
import { DoneStatus } from '../../src/protocol/tokens/done.ts';
import { TokenCode } from '../../src/protocol/tokens/index.ts';
import { sql } from '../../src/sql/statement.ts';
import { DataType } from '../../src/types/datatypes.ts';
import {
  open,
  openWith,
  rejection,
  replay,
  type ScriptedLogin,
  scripted,
  sent,
} from '../helpers/connections.ts';
import type { ClientMessage } from '../helpers/fake-server.ts';
import { type DynamicRequestParts, splitDynamicRequest } from '../helpers/params.ts';
import {
  doneBytes,
  eedBytes,
  type ResultColumn,
  rowBytes,
  rowFmt2Bytes,
  text8,
  tokenBytes,
} from '../helpers/tokens.ts';

const { MORE, COUNT, ERROR, EVENT, PROC } = DoneStatus;
const granted: ScriptedLogin = { capabilities: CANONICAL_CAPABILITIES };

/** The ACK ASE answers every dynamic request with (03 §4.2). */
function ack(
  id: string,
  status: number = DynamicStatus.SUPPRESS_PARAMFMT,
  order: ByteOrder = 'le',
): Buffer {
  return tokenBytes(order, TokenCode.DYNAMIC, (w) => {
    w.u8(DynamicOperation.ACK).u8(status);
    text8(w, id);
  });
}

/** The parameters' format a prepare returns: INT4 or VARCHAR(255), unnamed. */
function paramFormat(types: readonly ('int' | 'varchar')[]): Buffer {
  return tokenBytes('le', TokenCode.PARAMFMT2, (w) => {
    w.u16(types.length);
    for (const type of types) {
      text8(w, '');
      w.u32(0).i32(0);
      if (type === 'int') w.u8(DataType.INT4);
      else w.u8(DataType.VARCHAR).u8(255);
      text8(w, '');
    }
  });
}

const ROWS: ResultColumn[] = [{ name: 'id', type: 'int' }];

/** What ASE answers an execution of an insert: ACK, DONEINPROC, DONEPROC. */
function executed(id: string): Buffer[] {
  return [
    ack(id),
    doneBytes('le', MORE | COUNT | EVENT, 1, { code: TokenCode.DONEINPROC }),
    doneBytes('le', PROC, 1, { code: TokenCode.DONEPROC }),
  ];
}

interface DynamicScript {
  prepare?: (parts: DynamicRequestParts, sqlText: string) => Buffer[] | null;
  exec?: (parts: DynamicRequestParts) => Buffer[] | null;
  dealloc?: (parts: DynamicRequestParts) => Buffer[] | null;
}

/**
 * A server that answers dynamic requests as `script` says (`null` to keep
 * quiet), by default as ASE does an insert's; other SQL with a DONE. It
 * keeps a transaction open from `begin tran` to `commit` or `rollback`,
 * every response's last DONE saying so (INXACT).
 */
function dynamicServer(script: DynamicScript = {}, login: ScriptedLogin = granted) {
  let inTransaction = false;
  const answer = (sqlText: string, message: ClientMessage): Buffer[] | null => {
    const parts = splitDynamicRequest(message.payload, 'le');
    if (parts === undefined) {
      if (/^begin tran/.test(sqlText)) inTransaction = true;
      if (/^(commit|rollback) tran/.test(sqlText)) inTransaction = false;
      return [doneBytes('le')];
    }
    if (parts.operation === DynamicOperation.PREPARE) {
      const text = parts.statement.toString('utf8');
      return script.prepare
        ? script.prepare(parts, text)
        : [ack(parts.id), paramFormat(['int', 'varchar']), doneBytes('le')];
    }
    if (parts.operation === DynamicOperation.EXEC) {
      return script.exec ? script.exec(parts) : executed(parts.id);
    }
    return script.dealloc ? script.dealloc(parts) : [ack(parts.id, 0), doneBytes('le')];
  };
  return scripted((sqlText, message) => {
    const tokens = answer(sqlText, message);
    const last = tokens?.at(-1);
    if (inTransaction && last !== undefined) last[1] = (last[1] as number) | DoneStatus.INXACT;
    return tokens;
  }, login);
}

/** The dynamic requests the server received, taken apart. */
function dynamics(received: readonly ClientMessage[]): DynamicRequestParts[] {
  return received.flatMap((m) => splitDynamicRequest(m.payload, 'le') ?? []);
}

describe('prepare()', () => {
  it('prepares as create proc with a new id, DYNAMIC2, and describes the parameters and columns', async () => {
    const server = dynamicServer({
      prepare: (parts) => [
        ack(parts.id),
        paramFormat(['int']),
        rowFmt2Bytes('le', ROWS),
        doneBytes('le'),
      ],
    });
    const conn = await open(server);
    const ps = await conn.prepare('select id from t where id = ?');
    expect(ps.sql).toBe('select id from t where id = ?');
    expect(ps.parameters).toEqual([{ index: 0, type: 'int', wireType: DataType.INT4 }]);
    expect(ps.columns).toEqual([expect.objectContaining({ name: 'id', type: 'int' })]);
    const second = await conn.prepare('select id from t where id = ?');
    const [first, other] = dynamics(server.received);
    expect(first).toMatchObject({ wide: true, operation: DynamicOperation.PREPARE, status: 0 });
    expect(first?.statement.toString()).toBe(
      `create proc ${first?.id} as select id from t where id = ?`,
    );
    expect(first?.id).toMatch(/^ase_node_s\d+$/);
    expect(other?.id).not.toBe(first?.id);
    await ps.close();
    await second.close();
    await conn.close();
  });

  it('DYNAMIC where the server granted no WIDETABLE', async () => {
    const request = new Set(CANONICAL_CAPABILITIES.request);
    request.delete(RequestCapability.WIDETABLE);
    const server = dynamicServer({}, { capabilities: { ...CANONICAL_CAPABILITIES, request } });
    const conn = await open(server);
    const ps = await conn.prepare('insert t values (?, ?)');
    await ps.query([1, 'a']);
    await ps.close();
    expect(dynamics(server.received).map((d) => d.wide)).toEqual([false, false, false]);
    await conn.close();
  });

  it('sends a string for an int placeholder as an int; for a varchar one, as it is', async () => {
    const server = dynamicServer();
    const conn = await open(server);
    const ps = await conn.prepare('insert t (id, v) values (?, ?)');
    await ps.query(['5', '6']);
    await expect(ps.query(['five', 'x'])).rejects.toMatchObject({ code: 'EPARAM' });
    const exec = dynamics(server.received)[1];
    expect(exec?.formats.map((f) => f.dataType)).toEqual([DataType.INTN, DataType.VARCHAR]);
    expect(exec?.values).toEqual([5, '6']);
    await conn.close();
  });

  it(':name placeholders become ?s, and an execution sends the values in their order', async () => {
    const server = dynamicServer({
      prepare: (parts) => [ack(parts.id), paramFormat(['varchar', 'int']), doneBytes('le')],
    });
    const conn = await open(server);
    const ps = await conn.prepare('insert t (v, id) values (:v, :id)');
    expect(ps.parameters.map((p) => p.name)).toEqual(['v', 'id']);
    await ps.query({ id: 7, v: 'x' });
    const [prepare, exec] = dynamics(server.received);
    expect(prepare?.statement.toString()).toMatch(/ as insert t \(v, id\) values \(\?, \?\)$/);
    expect(exec?.values).toEqual(['x', 7]);
    expect(exec?.formats.map((f) => f.name)).toEqual(['', '']);
    await conn.close();
  });

  it('runs a statement ASE refuses to precompile (7332) as a query, as jConnect does', async () => {
    const server = dynamicServer({
      prepare: (parts) => [
        ack(parts.id),
        eedBytes('le', {
          number: 7332,
          severity: 15,
          message: 'The untyped variable ? is allowed only in...',
        }),
        doneBytes('le', ERROR, 1),
      ],
    });
    const conn = await open(server);
    const ps = await conn.prepare('select ? as a');
    expect(ps).toMatchObject({ precompiled: false, parameters: [], columns: [], closed: false });
    // It runs as query() would: a language command with the value.
    await ps.query([5]);
    // Nothing to deallocate: its options are checked all the same (#156).
    await expect(ps.close({ zz: 1 } as never)).rejects.toBeInstanceOf(TypeError);
    await expect(ps.close({ timeoutMs: 'x' } as never)).rejects.toBeInstanceOf(RangeError);
    expect(ps.closed).toBe(false);
    await ps.close();
    expect(ps.closed).toBe(true);
    await expect(ps.query([5])).rejects.toMatchObject({ code: 'ECLOSED' });
    expect(sent(server)).toEqual([
      expect.stringMatching(/^PREPARE ase_node_s\d+$/),
      'select @p1 as a',
    ]);
    expect(conn.state).toBe('ready');
    await conn.close();
  });

  it('deallocates a statement whose prepare was cut short once sent', async () => {
    let answer = false;
    const server = dynamicServer({
      prepare: (parts) => (answer ? [ack(parts.id), paramFormat([]), doneBytes('le')] : null),
    });
    const conn = await open(server);
    const error = await rejection(conn.prepare('select 1 where 1 = 1', { timeoutMs: 30 }));
    expect(error).toMatchObject({ code: 'ETIMEOUT' });
    answer = true;
    await conn.ping();
    const id = dynamics(server.received)[0]?.id;
    expect(sent(server)).toEqual([`PREPARE ${id}`, 'ATTN', 'SYNC 1', `DEALLOC ${id}`, 'LIST 3']);
    await conn.close();
  });

  it('refuses a statement whose placeholders the server counts otherwise, and deallocates it', async () => {
    const server = dynamicServer({
      prepare: (parts) => [ack(parts.id), paramFormat(['int', 'int']), doneBytes('le')],
    });
    const conn = await open(server);
    const error = await rejection(conn.prepare('select 1 from t where a = ?'));
    expect(error).toMatchObject({ code: 'EPARAM' });
    const id = dynamics(server.received)[0]?.id;
    expect(sent(server)).toEqual([`PREPARE ${id}`, `DEALLOC ${id}`]);
    await conn.close();
  });

  it('checks its arguments before anything is sent', async () => {
    const server = dynamicServer();
    const conn = await open(server);
    await expect(conn.prepare('')).rejects.toThrow(TypeError);
    await expect(conn.prepare(5 as never)).rejects.toThrow(TypeError);
    await expect(conn.prepare('select 1 where a = ? and b = :b')).rejects.toMatchObject({
      code: 'EPARAM',
    });
    await expect(conn.prepare('select 1 where a = ?', { timeoutMs: -1 })).rejects.toThrow(
      RangeError,
    );
    expect(sent(server)).toEqual([]);
    await conn.close();
  });
});

describe('PreparedStatement', () => {
  it('executes with the format, then leaves it out while it stays the same (capability 104)', async () => {
    const server = dynamicServer();
    const conn = await open(server);
    const ps = await conn.prepare('insert t values (?, ?)');
    const result = await ps.query([1, 'a']);
    expect(result.rowCounts).toEqual([1]);
    await ps.query([2, 'b']);
    await ps.query([3n ** 40n, 'c']); // another format: INTN(8) can't hold it, NUMN
    await ps.query([4, null]);
    await ps.query([5, null]);
    const execs = dynamics(server.received).filter((d) => d.operation === DynamicOperation.EXEC);
    expect(execs.map((e) => e.status)).toEqual([0x01, 0x09, 0x01, 0x01, 0x09]);
    expect(execs.map((e) => e.formatBytes.length > 0)).toEqual([true, false, true, true, false]);
    expect(execs[1]?.valuesBytes).toEqual(Buffer.from('d7' + '0402000000' + '0162', 'hex'));
    await conn.close();
  });

  it('sends the format again after an execution that failed, and never without capability 104', async () => {
    let fail = true;
    const server = dynamicServer({
      exec: (parts) => {
        if (!fail) return executed(parts.id);
        fail = false;
        return [
          ack(parts.id),
          eedBytes('le', { number: 2601, severity: 14, message: 'dup' }),
          doneBytes('le', ERROR),
        ];
      },
    });
    const conn = await open(server);
    const ps = await conn.prepare('insert t values (?, ?)');
    await expect(ps.query([1, 'a'])).rejects.toMatchObject({ number: 2601 });
    await ps.query([1, 'a']);
    await ps.query([2, 'b']);
    const statuses = dynamics(server.received)
      .filter((d) => d.operation === DynamicOperation.EXEC)
      .map((e) => e.status);
    expect(statuses).toEqual([0x01, 0x01, 0x09]);
    await conn.close();

    const request = new Set(CANONICAL_CAPABILITIES.request);
    request.delete(RequestCapability.REQ_DYNAMIC_SUPPRESS_PARAMFMT);
    const plain = dynamicServer({}, { capabilities: { ...CANONICAL_CAPABILITIES, request } });
    const other = await open(plain);
    const again = await other.prepare('insert t values (?, ?)');
    for (let k = 0; k < 3; k += 1) await again.query([k, 'x']);
    expect(
      dynamics(plain.received)
        .filter((d) => d.operation === DynamicOperation.EXEC)
        .map((e) => e.status),
    ).toEqual([0x01, 0x01, 0x01]);
    await other.close();
  });

  it('sends the format again after a cancelled execution', async () => {
    let quiet = true;
    const server = dynamicServer({ exec: (parts) => (quiet ? null : executed(parts.id)) });
    const conn = await open(server);
    const ps = await conn.prepare('insert t values (?, ?)');
    await expect(ps.query([1, 'a'], { timeoutMs: 30 })).rejects.toMatchObject({ code: 'ETIMEOUT' });
    quiet = false;
    await ps.query([1, 'a']);
    await ps.query([1, 'a']);
    const statuses = dynamics(server.received)
      .filter((d) => d.operation === DynamicOperation.EXEC)
      .map((e) => e.status);
    expect(statuses).toEqual([0x01, 0x01, 0x09]);
    await conn.close();
  });

  it('streams with execute(), rows as for a query', async () => {
    const server = dynamicServer({
      prepare: (parts) => [
        ack(parts.id),
        paramFormat(['int']),
        rowFmt2Bytes('le', ROWS),
        doneBytes('le'),
      ],
      exec: (parts) => [
        ack(parts.id),
        rowFmt2Bytes('le', ROWS),
        rowBytes('le', ROWS, [1]),
        rowBytes('le', ROWS, [2]),
        doneBytes('le', MORE | COUNT | EVENT, 2, { code: TokenCode.DONEINPROC }),
        doneBytes('le', PROC, 2, { code: TokenCode.DONEPROC }),
      ],
    });
    const conn = await open(server);
    const ps = await conn.prepare('select id from t where id > ?');
    const rows: unknown[] = [];
    for await (const row of ps.execute([0]).rows()) rows.push(row);
    expect(rows).toEqual([{ id: 1 }, { id: 2 }]);
    expect((await ps.query([0], { rowMode: 'array' })).rows).toEqual([[1], [2]]);
    await expect(ps.execute([0, 1]).collect()).rejects.toMatchObject({ code: 'EPARAM' });
    await conn.close();
  });

  it('close() deallocates once, after the executions before it; then executions are ECLOSED, unsent', async () => {
    const server = dynamicServer();
    const conn = await open(server);
    const ps = await conn.prepare('insert t values (?, ?)');
    // Bad options: refused at once, nothing sent, the statement still open (#156).
    await expect(ps.close({ zz: 1 } as never)).rejects.toBeInstanceOf(TypeError);
    expect(ps.closed).toBe(false);
    const running = ps.query([1, 'a']);
    const closing = ps.close();
    expect(ps.close()).toBe(closing);
    expect(ps.closed).toBe(true);
    await running;
    await closing;
    await expect(ps.query([2, 'b'])).rejects.toMatchObject({ code: 'ECLOSED' });
    await expect(ps.execute([2, 'b']).collect()).rejects.toMatchObject({ code: 'ECLOSED' });
    const id = dynamics(server.received)[0]?.id;
    expect(sent(server)).toEqual([`PREPARE ${id}`, `EXEC ${id}`, `DEALLOC ${id}`]);
    await conn.close();
  });

  it('a statement the server no longer has counts as deallocated (590)', async () => {
    const server = dynamicServer({
      dealloc: () => [
        ack('x', 0),
        eedBytes('le', {
          number: 590,
          severity: 16,
          message: "Prepared statement 'x' does not exist.",
        }),
        doneBytes('le', ERROR),
      ],
    });
    const conn = await open(server);
    const ps = await conn.prepare('insert t values (?, ?)');
    await ps.close();
    await conn.close();
  });

  it('a deallocation that fails can be tried again with close()', async () => {
    let fail = true;
    const server = dynamicServer({
      dealloc: (parts) => {
        if (!fail) return [ack(parts.id, 0), doneBytes('le')];
        fail = false;
        return [
          ack(parts.id, 0),
          eedBytes('le', { number: 999, severity: 16, message: 'no' }),
          doneBytes('le', ERROR),
        ];
      },
    });
    const conn = await open(server);
    const ps = await conn.prepare('insert t values (?, ?)');
    await expect(ps.close()).rejects.toMatchObject({ number: 999 });
    expect(ps.closed).toBe(true);
    await ps.close();
    const id = dynamics(server.received)[0]?.id;
    expect(sent(server)).toEqual([`PREPARE ${id}`, `DEALLOC ${id}`, `DEALLOC ${id}`]);
    await conn.close();
  });

  it('close() while the connection is closing resolves without a word', async () => {
    const server = dynamicServer();
    const conn = await open(server);
    const ps = await conn.prepare('insert t values (?, ?)');
    const closing = conn.close();
    await ps.close();
    await closing;
    expect(sent(server).filter((s) => s.startsWith('DEALLOC'))).toEqual([]);
  });

  it('a failed deallocation rejects, the statement closed all the same', async () => {
    const server = dynamicServer({
      dealloc: () => [
        ack('x', 0),
        eedBytes('le', { number: 999, severity: 16, message: 'no' }),
        doneBytes('le', ERROR),
      ],
    });
    const conn = await open(server);
    const ps = await conn.prepare('insert t values (?, ?)');
    await expect(ps.close()).rejects.toMatchObject({ number: 999 });
    expect(ps.closed).toBe(true);
    await expect(ps.query([1, 'a'])).rejects.toMatchObject({ code: 'ECLOSED' });
    await conn.close();
  });

  it('dies with its connection: closed, close() resolves without a word', async () => {
    const server = dynamicServer();
    const conn = await open(server);
    const ps = await conn.prepare('insert t values (?, ?)');
    await conn.close();
    expect(ps.closed).toBe(true);
    await ps.close();
    await expect(ps.query([1, 'a'])).rejects.toMatchObject({ code: 'ECLOSED' });
    expect(sent(server).filter((s) => s.startsWith('DEALLOC'))).toEqual([]);
  });

  it('in a transaction(): executions stop with it, close() still deallocates on the connection', async () => {
    const server = dynamicServer();
    const conn = await openWith(server, {});
    let statement: Awaited<ReturnType<typeof conn.prepare>> | undefined;
    await conn
      .transaction(async (tx) => {
        statement = await tx.prepare('insert t values (?, ?)');
        await statement.query([1, 'a']);
      })
      .catch(() => undefined);
    const ps = statement as NonNullable<typeof statement>;
    await expect(ps.query([2, 'b'])).rejects.toMatchObject({ code: 'ETRANSACTION' });
    await ps.close();
    expect(
      sent(server)
        .filter((s) => /^(PREPARE|EXEC|DEALLOC)/.test(s))
        .map((s) => s.split(' ')[0]),
    ).toEqual(['PREPARE', 'EXEC', 'DEALLOC']);
    await conn.close();
  });

  it('values are taken at the call: a Buffer changed after it sends what it was', async () => {
    const server = dynamicServer();
    const conn = await open(server);
    const ps = await conn.prepare('insert t values (?, ?)');
    const bytes = Buffer.from('ab');
    const done = ps.query([1, bytes]);
    bytes.write('zz');
    await done;
    const exec = dynamics(server.received).find((d) => d.operation === DynamicOperation.EXEC);
    expect(exec?.values[1]).toEqual(Buffer.from('ab'));
    await conn.close();
  });

  it('refuses output parameters', async () => {
    const server = dynamicServer();
    const conn = await open(server);
    const ps = await conn.prepare('insert t values (?, ?)');
    await expect(ps.query([1, sql.Output(sql.VarChar)])).rejects.toBeInstanceOf(AseError);
    await conn.close();
  });
});

describe('capture replay', () => {
  it.each(['jconnect', 'jtds'])(
    "%s/dml: the prepare, executions and deallocation are the client's, but for ids and DYNAMIC2",
    async (client) => {
      const { conn, capture, server } = await replay(`${client}/dml`);
      const order = capture.byteOrder;
      await conn.query('create table #t (id int primary key, v varchar(20) null)');
      const ps = await conn.prepare('insert into #t values (?, ?)');
      // jConnect and jTDS declare the varchar at 255, which the driver does when asked.
      for (const [id, v] of [
        [0, 'v0'],
        [1, 'v1'],
        [2, 'v2'],
      ] as const) {
        await ps.query([id, { type: sql.VarChar(255), value: v }]);
      }
      if (client === 'jconnect') await ps.close();

      const ours = server.received.flatMap((m) => splitDynamicRequest(m.payload, order) ?? []);
      const theirs = capture.messages.c2s.flatMap(
        (m) => splitDynamicRequest(m.payload, order) ?? [],
      );
      expect(ours.map((d) => d.operation)).toEqual(theirs.map((d) => d.operation));
      for (const [k, mine] of ours.entries()) {
        const their = theirs[k] as DynamicRequestParts;
        expect(mine.wide).toBe(true);
        // Theirs, with our id, as DYNAMIC2.
        if (mine.operation === DynamicOperation.PREPARE) {
          const sqlText = their.statement.toString('latin1').replace(/^create proc \w+ as /, '');
          expect(mine.dynamicBytes).toEqual(
            encodeDynamicPrepare(mine.id, Buffer.from(sqlText, 'latin1'), order, true),
          );
        } else if (mine.operation === DynamicOperation.DEALLOC) {
          expect(mine.dynamicBytes).toEqual(encodeDynamicDealloc(mine.id, order, true));
        } else {
          // jConnect leaves the format out after the first execution, as the
          // driver does where 104 was granted; jTDS doesn't ask for it.
          expect(mine.status).toBe(their.status);
          if (their.formatBytes.length > 0 && mine.formatBytes.length > 0) {
            expect(mine.formatBytes).toEqual(their.formatBytes);
          }
          expect(mine.valuesBytes).toEqual(their.valuesBytes);
        }
      }
      await conn.close();
    },
  );
});
