// Message tokens (EED, and the legacy ERROR/INFO) → the public
// ServerMessage, and the rules for telling errors from information
// (docs/protocol/03 §6).

import { ServerError, type ServerMessage } from '../errors.ts';
import type { Token } from '../protocol/tokens/decoders.ts';
import type { DoneToken } from '../protocol/tokens/done.ts';
import { EedStatus } from '../protocol/tokens/eed.ts';
import type { QueryResult } from '../result.ts';

/** SQLSTATE meaning "none" (03 §6.1). */
const NO_SQLSTATE = 'ZZZZZ';

/**
 * The messages among `tokens`, in order. EEDs flagged `TDS_EED_INFO` are
 * the client library's business (cluster redirects), not the
 * application's, and are left out (03 §6.1).
 */
export function serverMessages(tokens: readonly Token[]): ServerMessage[] {
  const messages: ServerMessage[] = [];
  for (const token of tokens) {
    const message = serverMessage(token);
    if (message !== undefined) messages.push(message);
  }
  return messages;
}

/** The message `token` carries, or `undefined` if it isn't one for the application. */
export function serverMessage(token: Token): ServerMessage | undefined {
  if (token.type === 'EED') {
    if ((token.status & EedStatus.INFO) !== 0) return undefined;
  } else if (token.type !== 'ERROR' && token.type !== 'INFO') {
    return undefined;
  }
  const { number, severity, state, message, server, procedure, line } = token;
  const sqlState = token.type === 'EED' ? token.sqlState : '';
  return {
    number,
    severity,
    state,
    message,
    ...(server !== '' && { server }),
    ...(procedure !== '' && { procedure }),
    line,
    ...(sqlState !== '' && sqlState !== NO_SQLSTATE && { sqlState }),
  };
}

/** Severity above 10 is an error; 10 and below is information (03 §6.3). */
export function isErrorMessage(message: ServerMessage): boolean {
  return message.severity > 10;
}

/**
 * Whether the tokens being read are an EED's extra data: the PARAMFMT and
 * PARAMS after an EED with `FOLLOWS`, which are the message's, not the
 * response's, up to the DONE(MORE) that closes them (03 §6.1). The FS
 * (p.217-219) ends the extra data with that DONE, and every live response
 * has it straight after the PARAMS (2601, 233, and `raiserror ... with
 * errordata` inside a procedure with output parameters, whose outputs came
 * after that DONE; 16.0 and 15.7). Other readings take only
 * the PARAMFMT and PARAMS that follow the EED; the two differ only if a
 * procedure's output parameters came between the PARAMS and the DONE,
 * which hasn't been seen.
 */
export class EedExtraData {
  private open = false;

  /** Inside an EED's extra data. */
  get active(): boolean {
    return this.open;
  }

  /** Opens the extra data if `token` is an EED that says some follows. */
  token(token: Token): void {
    if (token.type === 'EED' && (token.status & EedStatus.FOLLOWS) !== 0) this.open = true;
  }

  /** A DONE was read, which closes the extra data: whether it was open. */
  close(): boolean {
    const was = this.open;
    this.open = false;
    return was;
  }
}

/** Stands in for the message of a failed statement the server said nothing about. */
export const NO_MESSAGE: ServerMessage = {
  number: 0,
  severity: 0,
  state: 0,
  message: 'the server reported an error without a message',
  line: 0,
};

/**
 * The error a response stands for, from what it produced: its `messages`,
 * whether a DONE was flagged ERROR, and the results to attach as
 * `partial`. `undefined` if it succeeded. The error stands for the first
 * error-severity message; when a statement failed with informational
 * messages only (3621 "Command has been aborted" is class 10), for the
 * last message (`last`, when `messages` aren't all of them), or for none.
 * Every message given is attached either way.
 */
export function requestError(
  messages: readonly ServerMessage[],
  failed: boolean,
  partial?: QueryResult<unknown>,
  last: ServerMessage | undefined = messages.at(-1),
): ServerError | undefined {
  const error = messages.find(isErrorMessage) ?? (failed ? (last ?? NO_MESSAGE) : undefined);
  if (error === undefined) return undefined;
  // A `last` that wasn't kept is still part of what the error says.
  const attached =
    error === NO_MESSAGE || messages.includes(error) ? messages : [...messages, error];
  return new ServerError(error, { messages: attached, partial });
}

/** DONE, DONEPROC or DONEINPROC. */
export function isDone(token: Token): token is DoneToken {
  return token.type === 'DONE' || token.type === 'DONEPROC' || token.type === 'DONEINPROC';
}
