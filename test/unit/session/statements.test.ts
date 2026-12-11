// What a session knows of its prepared statements between requests (03 §4).

import { describe, expect, it } from 'vitest';
import { AseError, ServerError } from '../../../src/errors.ts';
import type { RequestEncoder } from '../../../src/session/encode.ts';
import type { ExecutionStream } from '../../../src/session/execution.ts';
import {
  PreparedStatements,
  type StatementHost,
  StatementRegistry,
} from '../../../src/session/statements.ts';
import type { RequestStreamer } from '../../../src/session/turn.ts';
import { DEFAULT_TYPE_MAPPING } from '../../../src/types/type-options.ts';

const A = Buffer.from([1, 2]);
const B = Buffer.from([3]);

describe('StatementRegistry', () => {
  it('never reuses an id', () => {
    const registry = new StatementRegistry();
    const first = registry.newId();
    registry.add(first);
    registry.delete(first);
    expect(registry.newId()).not.toBe(first);
    expect(first).toMatch(/^ase_node_s\d+$/);
  });

  it('leaves a format out only after an execution with the same one went through', () => {
    const registry = new StatementRegistry();
    const id = registry.newId();
    registry.add(id);
    const state = registry.get(id);
    if (state === undefined) throw new Error('no state');
    expect(registry.sending(state, A, true)).toBe(false);
    registry.succeeded(id, state, A);
    expect(registry.sending(state, A, false)).toBe(false);
    // The last one didn't go through (no succeeded()): send the format.
    expect(registry.sending(state, A, true)).toBe(false);
    registry.succeeded(id, state, A);
    expect(registry.sending(state, B, true)).toBe(false);
    registry.succeeded(id, state, A);
    expect(registry.sending(state, A, true)).toBe(true);
  });

  it('a success after the statement was deallocated changes nothing', () => {
    const registry = new StatementRegistry();
    const id = registry.newId();
    registry.add(id);
    const state = registry.get(id);
    if (state === undefined) throw new Error('no state');
    registry.sending(state, A, true);
    const taken = registry.take(id);
    registry.succeeded(id, state, A);
    expect(registry.has(id)).toBe(false);
    expect(taken?.lastFormat).toBeUndefined();
    if (taken !== undefined) registry.restore(id, taken);
    expect(registry.ids()).toEqual([id]);
    registry.clear();
    expect(registry.ids()).toEqual([]);
  });
});

/** A request as the fake host queued it: its message built at once, its outcome given. */
interface Queued {
  readonly sent: boolean;
}

/**
 * A host whose requests settle as `outcomes` say, in order (an error
 * rejects `collect()`), each message built at once.
 */
function fakeHost(outcomes: unknown[], closed = () => false) {
  const queued: Queued[] = [];
  const stream = ((encode: () => unknown) => {
    let sent = true;
    try {
      encode();
    } catch (error) {
      sent = false;
      queued.push({ sent });
      return { collect: () => Promise.reject(error) } as unknown as ExecutionStream<never>;
    }
    queued.push({ sent });
    const outcome = outcomes.shift();
    const result = { resultSets: [], rows: [], rowCounts: [], statementCounts: [], messages: [] };
    return {
      collect: () => (outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(result)),
    } as unknown as ExecutionStream<never>;
  }) as unknown as RequestStreamer;
  const encoder = {
    text: (text: string) => Buffer.from(text),
    wide: () => true,
  } as unknown as RequestEncoder;
  const host: StatementHost = {
    config: { byteOrder: 'le', types: DEFAULT_TYPE_MAPPING },
    stream,
    encoder,
    isClosed: closed,
  };
  return { statements: new PreparedStatements(host), queued };
}

const refusal = (number: number) =>
  new ServerError({ number, severity: 16, state: 1, message: 'refused', line: 1 });

describe('PreparedStatements', () => {
  it('keeps no statement after a prepare the server refused', async () => {
    const { statements, queued } = fakeHost([refusal(208)]);
    await expect(statements.prepare({ sql: 'select * from missing' })).rejects.toThrow('refused');
    expect(statements.has('ase_node_s1')).toBe(false);
    expect(queued).toHaveLength(1);
  });

  it('deallocates a prepare cut short once sent, unless the session closed', async () => {
    const cut = new AseError('ECANCEL', 'cancelled');
    const open = fakeHost([cut, undefined]);
    await expect(open.statements.prepare({ sql: 'select 1' })).rejects.toBe(cut);
    expect(open.queued).toHaveLength(2);
    await Promise.resolve();
    expect(open.statements.has('ase_node_s1')).toBe(false);

    const shut = fakeHost([cut], () => true);
    await expect(shut.statements.prepare({ sql: 'select 1' })).rejects.toBe(cut);
    expect(shut.queued).toHaveLength(1);
  });

  it('counts 590 as deallocated, and keeps the statement after another failure', async () => {
    const { statements } = fakeHost([undefined, refusal(590), undefined, refusal(3701)]);
    await statements.prepare({ sql: 'select 1' });
    await statements.deallocate('ase_node_s1');
    expect(statements.has('ase_node_s1')).toBe(false);

    await statements.prepare({ sql: 'select 2' });
    await expect(statements.deallocate('ase_node_s2')).rejects.toThrow('refused');
    expect(statements.has('ase_node_s2')).toBe(true);
  });

  it('forgets a statement whose deallocation failed once the session has closed', async () => {
    let closed = false;
    const { statements } = fakeHost([undefined, new AseError('ECLOSED', 'gone')], () => closed);
    await statements.prepare({ sql: 'select 1' });
    closed = true;
    await expect(statements.deallocate('ase_node_s1')).rejects.toThrow('gone');
    expect(statements.has('ase_node_s1')).toBe(false);
  });

  it('fails an execution of a deallocated statement unsent', async () => {
    const { statements, queued } = fakeHost([]);
    await expect(statements.execute({ id: 'ase_node_s9', params: [] }).collect()).rejects.toThrow(
      'has been deallocated',
    );
    expect(queued).toEqual([{ sent: false }]);
  });
});
