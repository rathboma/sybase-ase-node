// Opening a session (01 §6-§7): the stream, the login (and again, the
// password in clear, for a server too old to encrypt it under `prefer`), an
// expired password's change, then the setup. Bounded by the connect
// timeout and the caller's signal.

import { AseError, ServerError } from '../errors.ts';
import {
  CANONICAL_CAPABILITIES,
  type Capabilities,
  ResponseCapability,
} from '../protocol/capabilities.ts';
import { encodeLoginMessage, passwordBytes } from '../protocol/login/login-record.ts';
import { openStream } from '../transport/socket.ts';
import { charsetResolver } from './charsets.ts';
import { type LoginResult, Session, type SessionConfig } from './session.ts';

/**
 * Opens a session: the stream, the login with the password encrypted
 * unless `passwordEncryption` is `disable` (and a second stream and login,
 * the password in clear, for a server too old to encrypt it under `prefer`),
 * then the setup batch (`set textsize` and the session options, `use` for
 * `config.database`) and `config.init`. The connect timeout and `config.signal` cover all of it;
 * they reject with `ETIMEOUT` and `ECANCEL`. A refused login rejects with
 * `ELOGIN`, a failed setup with the server's error. A client charset with
 * no codec rejects with `ECHARSET` before anything is sent, and so does a
 * server charset with none once the server falls back to it. Whatever
 * fails, the stream is closed.
 */
/** What `padFixedLength` asks for: the canonical set and NOSTRIPBLANKS (response 34, 02 §6). */
const PAD_FIXED_LENGTH: Capabilities = Object.freeze({
  request: CANONICAL_CAPABILITIES.request,
  response: new Set([...CANONICAL_CAPABILITIES.response, ResponseCapability.RES_NOSTRIPBLANKS]),
});

export async function openSession(config: SessionConfig): Promise<Session> {
  const { host, port, connectTimeoutMs, signal, passwordEncryption } = config;
  // Before any traffic: a client charset with no codec is `ECHARSET`.
  const charsets = charsetResolver(config.codec);
  const clientCharset = charsets(config.charset);
  const loginMessage = (encryptPassword: boolean): Buffer =>
    encodeLoginMessage(
      {
        user: config.user,
        password: config.password,
        encryptPassword,
        appName: config.appName,
        hostName: config.hostName,
        hostProcess: config.hostProcess,
        language: config.language,
        charset: clientCharset,
        packetSize: config.packetSize,
        byteOrder: config.byteOrder,
      },
      config.padFixedLength ? PAD_FIXED_LENGTH : CANONICAL_CAPABILITIES,
    );
  // First, so a user name or password that can't be sent fails before
  // any traffic; an encrypted password is only encoded once the server
  // offers its key.
  const encrypt = passwordEncryption !== 'disable';
  const login = loginMessage(encrypt);
  passwordBytes(config.password, clientCharset);
  if (config.newPassword !== undefined) passwordBytes(config.newPassword, clientCharset);

  const controller = new AbortController();
  const aborted = controller.signal;
  let session: Session | undefined;
  const onSignal = (): void =>
    controller.abort(new AseError('ECANCEL', 'the connect was aborted', { cause: signal?.reason }));
  const onAbort = (): void => session?.destroy(aborted.reason as AseError);
  aborted.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onSignal();
  else signal?.addEventListener('abort', onSignal, { once: true });
  const timer =
    connectTimeoutMs > 0
      ? setTimeout(() => {
          const took = `connecting to ${host}:${port} took over ${connectTimeoutMs} ms`;
          controller.abort(new AseError('ETIMEOUT', took));
        }, connectTimeoutMs)
      : undefined;

  const start = async (message: Buffer, encrypted: boolean): Promise<[Session, LoginResult]> => {
    const stream = await openStream(
      { host, port, signal: aborted },
      config.socket,
      config.keepAliveDelayMs,
      config.tls,
    );
    const started = new Session(stream, config, charsets);
    session = started;
    aborted.throwIfAborted();
    return [started, await started.login(message, encrypted)];
  };

  try {
    let [opened, result] = await start(login, encrypt);
    if (result === 'retryInClear') {
      // An old server: start again, the password in clear (`prefer` only).
      opened.destroy();
      [opened] = await start(loginMessage(false), false);
    }
    const changed = await opened.renewExpiredPassword(config.newPassword);
    try {
      await opened.setup();
    } catch (error) {
      const failure = opened.loginScriptFailure ?? error;
      throw changed ? afterPasswordChange(failure) : failure;
    }
    return opened;
  } catch (error) {
    session?.destroy();
    // A failed login script's message (01 §6.4) may have come before the
    // request that then failed: it says why.
    throw aborted.aborted ? aborted.reason : (session?.loginScriptFailure ?? error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onSignal);
    aborted.removeEventListener('abort', onAbort);
  }
}

/**
 * `error`, a failure after the expired password was changed, saying so:
 * the caller's next connect must use the new password. A new error with
 * the same code and fields, `cause: error`, as `error` may be shared.
 */
function afterPasswordChange(error: unknown): unknown {
  if (!(error instanceof AseError)) return error;
  const message = `${error.message} (the expired password was changed to newPassword before this)`;
  if (error instanceof ServerError) {
    const { number, severity, state, procedure, line, server, sqlState, messages } = error;
    return new ServerError(
      {
        number,
        severity,
        state,
        line,
        message,
        ...(procedure !== undefined && { procedure }),
        ...(server !== undefined && { server }),
        ...(sqlState !== undefined && { sqlState }),
      },
      { code: error.code, messages, cause: error },
    );
  }
  return new AseError(error.code, message, { cause: error });
}
