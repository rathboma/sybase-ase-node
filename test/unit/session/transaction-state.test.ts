// The transaction helpers' memory of a session, and the slot that keeps
// transaction() calls on one handle from overlapping.

import { describe, expect, it } from 'vitest';
import { TransactionMemory, TransactionSlot } from '../../../src/session/transaction-state.ts';

describe('TransactionMemory', () => {
  it('remembers a changed isolation level until the transaction ends', () => {
    const memory = new TransactionMemory();
    expect(memory.restoresIsolation).toBe(false);
    memory.isolationChanged();
    expect(memory.restoresIsolation).toBe(true);
    memory.ended();
    expect(memory.restoresIsolation).toBe(false);
  });

  it('names each savepoint anew', () => {
    const memory = new TransactionMemory();
    expect([memory.nextSavepoint(), memory.nextSavepoint()]).toEqual([
      'sybase_ase_node_sp_1',
      'sybase_ase_node_sp_2',
    ]);
  });
});

describe('TransactionSlot', () => {
  it('is taken once until released', () => {
    const slot = new TransactionSlot();
    expect(slot.take()).toBe(true);
    expect(slot.busy).toBe(true);
    expect(slot.take()).toBe(false);
    slot.release();
    expect(slot.busy).toBe(false);
    expect(slot.take()).toBe(true);
  });
});
