// How a connection handle reaches its session (#98): which session a
// request may use, and what it checks. One object per handle: a plain
// connection's, a transaction's (refused once the transaction is over)
// and a pooled one's (refused once released) differ only here. Prepared
// statements and transactions made through a handle run through its access.

import type { OptionNames } from '../check.ts';
import type { PingOptions, QueryResult, RequestOptions } from '../result.ts';
import type { ResultOptions, Session, WaitOptions } from './session.ts';
import type { TransactionScope } from './transaction.ts';

export interface SessionAccess {
  /**
   * The session, for a request. Throws `ECLOSED` once the handle can't
   * take requests any more (a released pooled one), `ETRANSACTION` once
   * a transaction's is over.
   */
  live(): Session;
  /**
   * The session, for a request made through the handle's own methods:
   * {@link live}, and for a transaction's handle, refused while a
   * `transaction()` nested in it runs.
   */
  forRequest(): Session;
  /**
   * The session a prepared statement made through the handle is
   * deallocated on: throws `ECLOSED` once a pooled handle has been
   * released (the pool deallocates then); for a transaction's handle, its
   * connection's, as the statement outlives the transaction.
   */
  owner(): Session;
  /** The `transaction()` the handle was given for, if it was. */
  readonly scope: TransactionScope | undefined;
  /** What `options` says about the results, checked, the handle's defaults and turn check filled in. */
  resultOptions(
    options: RequestOptions | undefined,
    known?: OptionNames<RequestOptions>,
  ): ResultOptions;
  /** `options.signal` and `options.timeoutMs`, checked, and the handle's turn check. */
  waitOptions(options: PingOptions | undefined, known?: OptionNames<PingOptions>): WaitOptions;
  /** Runs a request through the query tracing channel when it has subscribers. */
  traced<T extends QueryResult<unknown>>(
    sql: string,
    procedure: string | undefined,
    run: () => Promise<T>,
  ): Promise<T>;
}

/** The session for a request ({@link SessionAccess.live}), or `undefined` where the handle can't take one any more. */
export function tryLive(access: SessionAccess): Session | undefined {
  try {
    return access.live();
  } catch {
    return undefined;
  }
}

/** The session to deallocate on ({@link SessionAccess.owner}), or `undefined` once there is none. */
export function tryOwner(access: SessionAccess): Session | undefined {
  try {
    return access.owner();
  } catch {
    return undefined;
  }
}
