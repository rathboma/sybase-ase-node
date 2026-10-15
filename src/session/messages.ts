// Message tokens (EED, and the legacy ERROR/INFO) → the public
// ServerMessage, and the rules for telling errors from information
// (docs/protocol/03 §6).

import { AseError, ServerError, type ServerMessage } from '../errors.ts';
import type { Token } from '../protocol/tokens/decoders.ts';
import { type DoneToken, hasError } from '../protocol/tokens/done.ts';
import { EedStatus } from '../protocol/tokens/eed.ts';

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
    if (token.type === 'EED') {
      if ((token.status & EedStatus.INFO) !== 0) continue;
    } else if (token.type !== 'ERROR' && token.type !== 'INFO') {
      continue;
    }
    const { number, severity, state, message, server, procedure, line } = token;
    const sqlState = token.type === 'EED' ? token.sqlState : '';
    messages.push({
      number,
      severity,
      state,
      message,
      ...(server !== '' && { server }),
      ...(procedure !== '' && { procedure }),
      line,
      ...(sqlState !== '' && sqlState !== NO_SQLSTATE && { sqlState }),
    });
  }
  return messages;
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
  const messages = serverMessages(tokens);
  const error = messages.find(isErrorMessage);
  if (error !== undefined) return new ServerError(error, { messages });
  const failed = tokens.some((t) => isDone(t) && hasError(t));
  return failed
    ? new AseError('ESERVER', 'the server reported an error without a message')
    : undefined;
}

/** DONE, DONEPROC or DONEINPROC. */
export function isDone(token: Token): token is DoneToken {
  return token.type === 'DONE' || token.type === 'DONEPROC' || token.type === 'DONEINPROC';
}
