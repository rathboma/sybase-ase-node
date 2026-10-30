// Message tokens (EED, and the legacy ERROR/INFO) → the public
// ServerMessage, and the rules for telling errors from information
// (docs/protocol/03 §6).

import { AseError, ServerError, type ServerMessage } from '../errors.ts';
import type { Token } from '../protocol/tokens/decoders.ts';
import { type DoneToken, hasError } from '../protocol/tokens/done.ts';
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
 * The error a response stands for, or `undefined` if it succeeded: the
 * first error-severity message, with every message of the response
 * attached; or, for a DONE flagged ERROR with no such message, a bare
 * `ESERVER` (03 §6.3).
 */
export function responseError(tokens: readonly Token[]): AseError | undefined {
  const failed = tokens.some((t) => isDone(t) && hasError(t));
  return requestError(serverMessages(tokens), failed);
}

/**
 * {@link responseError} from what a response produced: its `messages`,
 * whether a DONE was flagged ERROR, and the results to attach to a
 * `ServerError` as `partial`.
 */
export function requestError(
  messages: readonly ServerMessage[],
  failed: boolean,
  partial?: QueryResult<unknown>,
): AseError | undefined {
  const error = messages.find(isErrorMessage);
  if (error !== undefined) return new ServerError(error, { messages, partial });
  return failed
    ? new AseError('ESERVER', 'the server reported an error without a message')
    : undefined;
}

/** DONE, DONEPROC or DONEINPROC. */
export function isDone(token: Token): token is DoneToken {
  return token.type === 'DONE' || token.type === 'DONEPROC' || token.type === 'DONEINPROC';
}
