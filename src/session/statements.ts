// The prepared statements of one session (03 §4): their requests
// (DYNAMIC PREPARE, EXEC, DEALLOC), which the session queues and streams
// like any other, and what it knows of them between requests: their ids,
// and what the server last kept of each one's parameter format.

import { AseError, ServerError } from '../errors.ts';
import { RequestCapability } from '../protocol/capabilities.ts';
import {
  encodeDynamicDealloc,
  encodeDynamicExec,
  encodeDynamicPrepare,
  encodeExecFormat,
} from '../protocol/requests/dynamic.ts';
import type { Token } from '../protocol/tokens/decoders.ts';
import { hasError } from '../protocol/tokens/done.ts';
import type { ParamFormat } from '../protocol/tokens/paramfmt.ts';
import type { Row } from '../result.ts';
import { noop } from '../util.ts';
import type { RequestEncoder } from './encode.ts';
import type { ExecutionStream } from './execution.ts';
import { isDone, isErrorMessage, serverMessage } from './messages.ts';
import type { RequestStreamer } from './turn.ts';
import type {
  Prepared,
  PreparedExecRequest,
  PrepareRequest,
  SessionConfig,
  WaitOptions,
} from './types.ts';

/** "Prepared statement ... does not exist" (LIVE). */
const NO_SUCH_STATEMENT = 590;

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

/** What {@link PreparedStatements} needs of its session. */
export interface StatementHost {
  readonly config: Pick<SessionConfig, 'byteOrder' | 'types'>;
  /** Queues a request (Session.stream). */
  readonly stream: RequestStreamer;
  /** Builds messages as the session's charset and capabilities are when a request's turn comes. */
  readonly encoder: RequestEncoder;
  /** The session has closed: its statements are gone with it. */
  isClosed(): boolean;
}

/**
 * A session's prepared statements and their requests (03 §4), each queued
 * on the session after any request before it.
 */
export class PreparedStatements {
  private readonly host: StatementHost;
  private readonly registry = new StatementRegistry();

  constructor(host: StatementHost) {
    this.host = host;
  }

  /**
   * Prepares `request.sql` (`?` placeholders, in the session charset when
   * its turn comes) as a statement of this session (03 §4): one DYNAMIC
   * PREPARE (DYNAMIC2 when the server granted WIDETABLE) whose text is
   * `create proc <id> as <sql>`, the id new to the session. Resolves with
   * the id, the parameter formats the server inferred, and the columns of
   * the first result set it described. A prepare the server refuses (7332
   * for a `?` outside a WHERE, SET or VALUES, 208 for a missing table)
   * rejects with its `ServerError` and leaves no statement behind (LIVE).
   * One cut short once sent (a cancel, a timeout) may have left one: it is
   * deallocated in the background, whatever that answers.
   */
  async prepare(request: PrepareRequest): Promise<Prepared> {
    const { config, encoder } = this.host;
    const id = this.registry.newId();
    let params: readonly ParamFormat[] = [];
    let formatSeen = false;
    let sent = false;
    const encode = (): Buffer => {
      const payload = encodeDynamicPrepare(
        id,
        encoder.text(request.sql),
        config.byteOrder,
        encoder.wide(),
      );
      this.registry.add(id);
      sent = true;
      return payload;
    };
    const observe = (token: Token): void => {
      // The parameters' format comes before any row format (LIVE).
      if ((token.type === 'PARAMFMT' || token.type === 'PARAMFMT2') && !formatSeen) {
        formatSeen = true;
        params = token.params;
      } else if (token.type === 'ROWFMT' || token.type === 'ROWFMT2') {
        formatSeen = true;
      }
    };
    const execution = this.host.stream<Row>(
      encode,
      request.sql,
      { ...request, errors: 'throw' },
      { observe },
    );
    try {
      const result = await execution.collect();
      return { id, params, columns: result.resultSets[0]?.columns ?? [] };
    } catch (error) {
      if (sent) {
        if (error instanceof ServerError) {
          // A refused prepare leaves nothing (LIVE: a later EXEC is 590).
          this.registry.delete(id);
        } else if (!this.host.isClosed()) {
          void this.deallocate(id).catch(noop);
        }
      }
      throw error;
    }
  }

  /**
   * Executes prepared statement `request.id` with `request.params`, in
   * order, and streams its results as `Session.execute()` does: DYNAMIC
   * EXEC, then PARAMFMT and PARAMS. The values are encoded as a procedure
   * call's (a BLOB with its LOB usertype, LIVE), unnamed (03 §4.3). Where
   * the server granted capability 104 and the statement's last execution,
   * read to its end without an error, sent the very same format, the
   * format is left out (`SUPPRESS_PARAMFMT`), as jConnect does; the server
   * keeps the last format per statement (LIVE). A statement that has been
   * deallocated fails the execution with `ECLOSED`, unsent.
   */
  execute<R>(request: PreparedExecRequest): ExecutionStream<R> {
    const { encoder } = this.host;
    const { id, params, types = this.host.config.types } = request;
    let state: StatementState | undefined;
    let format: Buffer | undefined;
    let failed = false;
    const encode = (): Buffer => {
      state = this.registry.get(id);
      if (state === undefined) {
        throw new AseError('ECLOSED', `the prepared statement ${id} has been deallocated`);
      }
      const encoded = encoder.params(params, types, 'dynamic');
      const options = { ...encoder.options(), wide: encoder.wide() };
      format = encoded.length === 0 ? undefined : encodeExecFormat(encoded, options);
      const suppress = this.registry.sending(
        state,
        format,
        encoder.grants(RequestCapability.REQ_DYNAMIC_SUPPRESS_PARAMFMT),
      );
      return encodeDynamicExec(id, encoded, { ...options, suppressFormat: suppress, format });
    };
    const observe = (token: Token): void => {
      if (isDone(token)) {
        if (hasError(token)) failed = true;
        return;
      }
      const message = serverMessage(token);
      if (message !== undefined && isErrorMessage(message)) failed = true;
    };
    const settled = (error: unknown): void => {
      if (error === undefined && !failed && state !== undefined) {
        this.registry.succeeded(id, state, format);
      }
    };
    return this.host.stream<R>(encode, undefined, request, { observe, settled });
  }

  /**
   * Deallocates prepared statement `id` (DYNAMIC DEALLOC). The session
   * forgets it at its turn; a statement the server doesn't have (590)
   * counts as deallocated. Rejects as `Session.ping()` does, and with the
   * server's error; then the session keeps it, for {@link deallocateAll}.
   */
  deallocate(id: string, options: WaitOptions = {}): Promise<void> {
    const { config, encoder } = this.host;
    let state: StatementState | undefined;
    const encode = (): Buffer => {
      state = this.registry.take(id);
      return encodeDynamicDealloc(id, config.byteOrder, encoder.wide());
    };
    return this.host
      .stream<never>(encode, undefined, { ...options, errors: 'throw' })
      .collect()
      .then(noop, (error: unknown) => {
        if (error instanceof ServerError && error.number === NO_SUCH_STATEMENT) return;
        if (state !== undefined && !this.host.isClosed()) this.registry.restore(id, state);
        throw error;
      });
  }

  /**
   * Deallocates every statement the session knows of now, one request
   * each. Rejects with the first failure. A prepare still queued isn't
   * known yet: the caller waits for the queue first (`Session.deallocateAll()`).
   */
  async deallocateAll(): Promise<void> {
    for (const id of this.registry.ids()) await this.deallocate(id);
  }

  /** Statement `id` is prepared on this session and hasn't been deallocated, as far as it knows. */
  has(id: string): boolean {
    return this.registry.has(id);
  }

  /** The session is gone, and its statements with it (03 §4.3). */
  clear(): void {
    this.registry.clear();
  }
}
