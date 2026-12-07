// The prepared statements of one session (03 §4): their ids, and what
// the server last kept of each one's parameter format. The requests
// themselves (DYNAMIC PREPARE, EXEC, DEALLOC) are the session's; this is
// what it knows between them.

/**
 * Statement ids: this, then a number never used before on the session,
 * so an id is never reused even when a statement's fate is unknown.
 */
const STATEMENT_PREFIX = 'ase_node_s';

/** What the session knows of one prepared statement. */
export interface StatementState {
  /**
   * The PARAMFMT the last execution sent, once it went through without
   * an error: the server's for the statement, which the next execution
   * may then leave out (03 §4.1).
   */
  lastFormat: Buffer | undefined;
}

/** The statements prepared on a session and not deallocated, as far as it knows. */
export class StatementRegistry {
  private readonly byId = new Map<string, StatementState>();
  private count = 0;

  /** An id new to the session. */
  newId(): string {
    return `${STATEMENT_PREFIX}${++this.count}`;
  }

  /** `id`'s prepare is being sent: the server may have it from now on. */
  add(id: string): void {
    this.byId.set(id, { lastFormat: undefined });
  }

  get(id: string): StatementState | undefined {
    return this.byId.get(id);
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  /** The server doesn't have `id` (a refused prepare, a deallocation). */
  delete(id: string): void {
    this.byId.delete(id);
  }

  /** Forgets `id` as its deallocation is sent; returns what to {@link restore} if that fails. */
  take(id: string): StatementState | undefined {
    const state = this.byId.get(id);
    this.byId.delete(id);
    return state;
  }

  /** `id`'s deallocation failed: the server still has it. */
  restore(id: string, state: StatementState): void {
    this.byId.set(id, state);
  }

  /**
   * An execution of `state`'s statement is being sent with `format`:
   * whether the format may be left out (the server granted it, and has
   * the same one from the last execution). Until this execution is known
   * to have gone through ({@link succeeded}), the server's may be another.
   */
  sending(state: StatementState, format: Buffer | undefined, canSuppress: boolean): boolean {
    const suppress =
      format !== undefined && canSuppress && state.lastFormat?.equals(format) === true;
    state.lastFormat = undefined;
    return suppress;
  }

  /** An execution sent with `format` went through without an error. */
  succeeded(id: string, state: StatementState, format: Buffer | undefined): void {
    if (this.byId.get(id) === state) state.lastFormat = format;
  }

  ids(): string[] {
    return [...this.byId.keys()];
  }

  /** The session is gone, and its statements with it. */
  clear(): void {
    this.byId.clear();
  }
}
