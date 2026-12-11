// Opening a session (01 §6-§7): the stream, the login (and again, the
// password in clear, for a server too old to encrypt it under `prefer`), an
// expired password's change, then the setup. Bounded by the connect
// timeout and the caller's signal.

import { AseError, reworded } from '../errors.ts';
import {
  CANONICAL_CAPABILITIES,
  type Capabilities,
  ResponseCapability,
} from '../protocol/capabilities.ts';
import { encodeLoginMessage, passwordBytes } from '../protocol/login/login-record.ts';
import { quoteIdentifier } from '../sql/identifier.ts';
import { openStream } from '../transport/socket.ts';
import { noop } from '../util.ts';
import { onAbort } from './abort.ts';
import { charsetResolver } from './charsets.ts';
import { type LoginResult, Session, type SessionConfig } from './session.ts';

/** What `padFixedLength` asks for: the canonical set and NOSTRIPBLANKS (response 34, 02 §6). */
const PAD_FIXED_LENGTH: Capabilities = Object.freeze({
  request: CANONICAL_CAPABILITIES.request,
  response: new Set([...CANONICAL_CAPABILITIES.response, ResponseCapability.RES_NOSTRIPBLANKS]),
});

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
  const stopDestroying = onAbort(aborted, () => session?.destroy(aborted.reason as AseError));
  // The shared watcher (#109): a signal given to many connects keeps one listener.
  const unwatch = signal === undefined ? noop : onAbort(signal, onSignal);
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
      await opened.setup(setupRequests(config));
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
    unwatch();
    stopDestroying();
  }
}

/**
 * `error`, a failure after the expired password was changed, saying so:
 * the caller's next connect must use the new password. A new error with
 * the same code and fields, `cause: error`, as `error` may be shared.
 */
function afterPasswordChange(error: unknown): unknown {
  if (!(error instanceof AseError)) return error;
  return reworded(
    error,
    (message) => `${message} (the expired password was changed to newPassword before this)`,
  );
}

/**
 * The setup requests (03 §11.5-11.6, D22): one batch of `set textsize`,
 * the session options, the isolation level and `use` for the configured
 * database; then the caller's `init` SQL, as a request of its own.
 */
export function setupRequests(config: SessionConfig): string[] {
  const { textSize, quotedIdentifier, chained, ansiNull, isolationLevel, database, init } = config;
  const statements = [
    `set textsize ${textSize}`,
    `set quoted_identifier ${onOff(quotedIdentifier)}`,
    `set chained ${onOff(chained)}`,
    `set ansinull ${onOff(ansiNull)}`,
    `set transaction isolation level ${isolationLevel}`,
  ];
  if (database !== undefined) statements.push(`use ${quoteIdentifier(database)}`);
  const requests = [statements.join('\n')];
  if (init !== undefined) requests.push(init);
  return requests;
}

function onOff(value: boolean): string {
  return value ? 'on' : 'off';
}
