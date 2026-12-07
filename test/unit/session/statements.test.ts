// What a session knows of its prepared statements between requests (03 §4).

import { describe, expect, it } from 'vitest';
import { StatementRegistry } from '../../../src/session/statements.ts';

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
