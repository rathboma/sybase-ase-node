// The driver's error types (docs/research/ecosystem.md §4.3). Errors stay
// flat: a `code` to switch on, the server's fields on `ServerError`, and the
// underlying error, if any, as `cause`.

import type { QueryResult } from './result.ts';

/**
 * What went wrong, as a stable string to switch on:
 *
 * - `ECONNECT`: the TCP connection couldn't be opened.
 * - `ETLS`: TLS failed: the handshake, the `tls` options, or the connection
 *   after it; or a TLS port answered a connection made without `tls`.
 * - `ELOGIN`: the server refused the login.
 * - `ETIMEOUT`: a connect, request or pool timeout ran out.
 * - `ECANCEL`: the request was cancelled.
 * - `ECANCEL_TIMEOUT`: the server didn't acknowledge a cancel in time, so
 *   the connection was dropped.
 * - `ESOCKET`: the socket failed.
 * - `ECLOSED`: the connection is closed.
 * - `EPROTOCOL`: the server sent bytes that aren't valid TDS, or uses a
 *   feature the driver doesn't support.
 * - `ECHARSET`: text couldn't be converted to or from the session character set.
 * - `EPARAM`: the parameters can't be sent: the SQL's placeholders and the
 *   values don't match, there are too many, or a value can't be sent as
 *   the requested type.
 * - `ESERVER`: the server reported an error (see {@link ServerError}).
 * - `ETRANSACTION`: `transaction()` couldn't end the transaction as its
 *   function left it: the server had rolled it back (a deadlock, a
 *   batch-aborting error), or the function ended it or began one it left
 *   open; or a transaction couldn't be rolled back, so its connection was
 *   closed.
 * - `EPOOL_TIMEOUT`: no pooled connection became free in time.
 */
export type AseErrorCode =
  | 'ECONNECT'
  | 'ETLS'
  | 'ELOGIN'
  | 'ETIMEOUT'
  | 'ECANCEL'
  | 'ECANCEL_TIMEOUT'
  | 'ESOCKET'
  | 'ECLOSED'
  | 'EPROTOCOL'
  | 'ECHARSET'
  | 'EPARAM'
  | 'ESERVER'
  | 'ETRANSACTION'
  | 'EPOOL_TIMEOUT';

/** One message from the server: an error, a warning or an informational `print`. */
export interface ServerMessage {
  readonly number: number;
  /** Above 10 is an error. */
  readonly severity: number;
  readonly state: number;
  readonly message: string;
  readonly server?: string;
  readonly procedure?: string;
  readonly line: number;
  readonly sqlState?: string;
}

// The brand behind `isAseError()` and `instanceof`. A registered symbol is
// the same in every copy of the package, so an error thrown by one copy
// (the ESM build next to the CJS one, or two versions in one node_modules)
// still passes the checks of another, where the prototype chain wouldn't.
// Its value on a prototype names the class.
const BRAND = Symbol.for('sybase-ase-node.error');

function brandOf(value: unknown): unknown {
  return typeof value === 'object' && value !== null
    ? (value as { [BRAND]?: unknown })[BRAND]
    : undefined;
}

/**
 * Every error the driver throws or rejects with. `instanceof` works across
 * copies of the package, for `ServerError` too; so does {@link isAseError}.
 */
export class AseError extends Error {
  readonly code: AseErrorCode;
  /**
   * What came back before the error. On a {@link ServerError}, see there.
   * When `executeMany()` is cut short (a cancel, a timeout, the connection
   * lost), its `BatchResult` so far: the rows it counts ran (and, outside
   * a transaction, committed); rows after them may have run too, unseen.
   */
  declare readonly partial?: QueryResult<unknown> | undefined;

  /** `partial`: see above; given, it is set as an own property. */
  constructor(
    code: AseErrorCode,
    message: string,
    options?: ErrorOptions & { partial?: QueryResult<unknown> | undefined },
  ) {
    super(message, options);
    this.code = code;
    if (options?.partial !== undefined) {
      // Configurable and writable, so ServerError's own field can take it over.
      Object.defineProperty(this, 'partial', {
        value: options.partial,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
}

/**
 * An error reported by the server (severity above 10), with its fields.
 * `messages` holds everything the request produced, warnings and prints
 * included, not just this error. A query that fails this way rejects only
 * once the server has sent all of its response, so the connection stays
 * usable; what it returned is in `partial`.
 */
export class ServerError extends AseError {
  readonly number: number;
  readonly severity: number;
  readonly state: number;
  readonly procedure: string | undefined;
  readonly line: number;
  readonly server: string | undefined;
  readonly sqlState: string | undefined;
  readonly messages: readonly ServerMessage[];
  /**
   * For a query: the results it returned all the same, from the
   * statements before the error and, when the batch went on after it,
   * those after. `messages` and `partial.messages` are the same.
   */
  override readonly partial: QueryResult<unknown> | undefined;
  /**
   * For `executeMany()`: the index of the row whose statement failed, or
   * `undefined` when the statement failed before running any row.
   * `partial` is then the batch's `BatchResult`.
   */
  readonly row: number | undefined;

  /**
   * `error` is the message this error stands for. `code` is `ESERVER`,
   * or `ELOGIN` when the server refused a login.
   */
  constructor(
    error: ServerMessage,
    options?: ErrorOptions & {
      code?: AseErrorCode;
      messages?: readonly ServerMessage[];
      partial?: QueryResult<unknown> | undefined;
      row?: number | undefined;
    },
  ) {
    super(options?.code ?? 'ESERVER', error.message, options);
    this.number = error.number;
    this.severity = error.severity;
    this.state = error.state;
    this.procedure = error.procedure;
    this.line = error.line;
    this.server = error.server;
    this.sqlState = error.sqlState;
    this.messages = options?.messages ?? [error];
    this.partial = options?.partial;
    this.row = options?.row;
  }
}

for (const [cls, name] of [
  [AseError, 'AseError'],
  [ServerError, 'ServerError'],
] as const) {
  // Non-enumerable, on the prototype, so errors print and compare by their fields alone.
  Object.defineProperty(cls.prototype, 'name', { value: name, writable: true, configurable: true });
  Object.defineProperty(cls.prototype, BRAND, { value: name });
  // `instanceof` checks the brand. A subclass defined elsewhere inherits
  // this and gets the ordinary prototype check.
  Object.defineProperty(cls, Symbol.hasInstance, {
    value(this: unknown, value: unknown): boolean {
      if (this !== cls) return Function.prototype[Symbol.hasInstance].call(this, value);
      return cls === AseError ? isAseError(value) : brandOf(value) === name;
    },
  });
}

/**
 * `error` again with its message changed by `reword` (a prefix saying
 * which row or parameter, a note on what happened before): a new error of
 * the same kind, with the same code and fields, `cause: error`, as `error`
 * may be shared. Works on an `AseError`, a `ServerError` and a
 * `TypeError`; anything else is returned as it is.
 */
export function reworded(error: unknown, reword: (message: string) => string): unknown {
  if (error instanceof ServerError) {
    const { number, severity, state, procedure, line, server, sqlState } = error;
    const { code, messages, partial, row } = error;
    return new ServerError(
      {
        number,
        severity,
        state,
        line,
        message: reword(error.message),
        ...(procedure !== undefined && { procedure }),
        ...(server !== undefined && { server }),
        ...(sqlState !== undefined && { sqlState }),
      },
      { code, messages, partial, row, cause: error },
    );
  }
  if (error instanceof AseError) {
    return new AseError(error.code, reword(error.message), {
      cause: error,
      partial: error.partial,
    });
  }
  if (error instanceof TypeError) return new TypeError(reword(error.message), { cause: error });
  return error;
}

/** True for any error from this driver, whichever copy of the package made it. */
export function isAseError(value: unknown): value is AseError {
  // Any class name: a newer copy may brand subclasses this one doesn't know.
  return typeof brandOf(value) === 'string';
}
