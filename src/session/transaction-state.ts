// What the transaction helpers (src/session/transaction.ts) remember about
// a session's transaction, and the guard that keeps `transaction()` calls
// on one handle from overlapping. Plain state with no session, so it is
// tested on its own.

/** What the helpers remember about a session's transaction: one per session. */
export class TransactionMemory {
  private changedIsolation = false;
  private savepointCount = 0;

  /**
   * A transaction begun through the API set an isolation level other
   * than the session's: it goes back once the transaction ends.
   */
  get restoresIsolation(): boolean {
    return this.changedIsolation;
  }

  /** A transaction begun through the API is setting an isolation level other than the session's. */
  isolationChanged(): void {
    this.changedIsolation = true;
  }

  /** No transaction is open any more: the session's isolation level is known to be back. */
  ended(): void {
    this.changedIsolation = false;
  }

  /** The name of a new savepoint for a nested `transaction()`, never used before on the session. */
  nextSavepoint(): string {
    this.savepointCount += 1;
    return `sybase_ase_node_sp_${this.savepointCount}`;
  }
}

/**
 * Set while a `transaction()` runs: on a connection handle for a top-level
 * one, on a transaction's scope for one nested in it. Per handle, not per
 * session: a pool's next holder isn't kept waiting by a released one's
 * transaction, whose requests are refused anyway.
 */
export class TransactionSlot {
  private taken = false;

  /** A `transaction()` is running in it. */
  get busy(): boolean {
    return this.taken;
  }

  /** Takes the slot: false if it is taken already. */
  take(): boolean {
    if (this.taken) return false;
    this.taken = true;
    return true;
  }

  release(): void {
    this.taken = false;
  }
}
