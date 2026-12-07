// TLS from the first byte (docs/protocol/01 §8): the handshake over the
// stream that was opened (TCP, or the `socket` hook's), then a stream that
// sends each packet as TLS records of its own, which ASE needs (01 §8.2).

import { constants } from 'node:crypto';
import { isIP } from 'node:net';
import { Duplex } from 'node:stream';
import {
  type ConnectionOptions,
  createSecureContext,
  type SecureContext,
  type TLSSocket,
  connect as tlsConnect,
} from 'node:tls';
import { AseError, isAseError } from '../errors.ts';
import { errorMessage } from '../util.ts';
import type { SocketOptions } from './socket.ts';

/**
 * Over TLS 1.0 with a CBC cipher, OpenSSL sends an empty record before each
 * record (its BEAST countermeasure), and ASE then misreads the login (01
 * §8.2). The attack it counters needs chosen plaintext injected into the
 * connection, which a database client doesn't let happen; TLS 1.1 and later
 * aren't affected either way.
 */
const NO_EMPTY_FRAGMENTS = constants.SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS;

/**
 * The secure context for `options` (the CA, certificates, versions,
 * ciphers...), with the option ASE needs added to `secureOptions`. The
 * driver makes it rather than take the caller's: Node reads
 * `secureOptions` only when it makes the context itself. Throws `ETLS`
 * when OpenSSL can't use the options (a wrong key passphrase, a PEM that
 * isn't one, no cipher matching), and Node's `TypeError` or `RangeError`
 * for one that can't be right (a `minVersion` that isn't a version).
 */
export function secureContextFor(options: ConnectionOptions): SecureContext {
  try {
    return createSecureContext({
      ...options,
      secureOptions: (options.secureOptions ?? 0) | NO_EMPTY_FRAGMENTS,
    });
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) throw error;
    throw new AseError('ETLS', `the tls options can't be used: ${describe(error)}`, {
      cause: error,
    });
  }
}

/**
 * Runs the TLS handshake over `stream` with the caller's `options` and
 * resolves with the stream to speak TDS over. `options.secureContext`, when
 * set, must come from {@link secureContextFor}; one is made otherwise. The
 * certificate is checked against `options.servername`, else `host`; SNI is
 * `options.servername`, else `host` unless that is an IP address (RFC 6066
 * has no SNI for those). Rejects with `ETLS` (its `cause` Node's error)
 * when the handshake fails, or with `signal.reason` once the signal aborts;
 * either way `stream` is destroyed.
 */
export function startTls(
  stream: Duplex,
  options: ConnectionOptions,
  { host, port, signal }: SocketOptions,
): Promise<Duplex> {
  let socket: TLSSocket;
  try {
    signal.throwIfAborted();
    socket = tlsConnect({
      ...options,
      socket: stream,
      host,
      servername: options.servername ?? (isIP(host) === 0 ? host : undefined),
      secureContext: options.secureContext ?? secureContextFor(options),
    });
  } catch (error) {
    stream.destroy();
    return Promise.reject(
      signal.aborted || isAseError(error) || error instanceof TypeError
        ? error
        : new AseError('ETLS', `TLS couldn't start: ${describe(error)}`, { cause: error }),
    );
  }
  return new Promise((resolve, reject) => {
    const settle = (): void => {
      signal.removeEventListener('abort', onAbort);
      socket.off('secureConnect', onSecure);
      socket.off('error', onError);
    };
    const fail = (error: unknown): void => {
      settle();
      // Errors after this one, the stream's own included, have no one to hear them.
      socket.on('error', () => undefined);
      socket.destroy();
      stream.destroy();
      reject(error);
    };
    const onSecure = (): void => {
      settle();
      resolve(recordPerWrite(socket));
    };
    const onError = (error: Error): void => fail(handshakeError(error, host, port, options));
    const onAbort = (): void => fail(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    socket.once('secureConnect', onSecure);
    socket.once('error', onError);
  });
}

/**
 * `socket` as a stream whose every write goes out as TLS records of its
 * own: a write is handed to `socket` only once the one before it has gone.
 * Node puts writes queued behind one in progress, corked ones included,
 * into one record, and ASE answers no request whose packets share a record
 * (01 §8.2); the transport writes a packet at a time, so this sends a
 * record per packet (two, for a packet over TLS's 16 KiB record limit,
 * which ASE takes: LIVE with 32 KiB packets). The attention packet queues behind the request it
 * cancels, so it still never lands between two of its packets. A TLS error
 * after the handshake (an alert: TLS 1.3 servers refuse a client
 * certificate after it) fails the stream with `ETLS`.
 */
export function recordPerWrite(socket: TLSSocket): Duplex {
  let ended = false;
  const stream = new Duplex({
    write(chunk: Buffer, _encoding, done) {
      socket.write(chunk, done);
    },
    read() {
      socket.resume();
    },
    final(done) {
      socket.end();
      done();
    },
    destroy(error, done) {
      socket.destroy();
      done(error);
    },
  });
  socket.on('data', (data: Buffer) => {
    if (!stream.push(data)) socket.pause();
  });
  socket.once('end', () => {
    ended = true;
    stream.push(null);
  });
  socket.on('error', (error: NodeTlsError) => {
    stream.destroy(
      error.code?.startsWith('ERR_SSL_')
        ? new AseError('ETLS', `TLS failed: ${describe(error)}`, { cause: error })
        : error,
    );
  });
  // Closed without an end (destroyed, reset): the stream closes too. After
  // an end, it ends once what came before is read, and then closes.
  socket.once('close', () => {
    if (!ended) stream.destroy();
  });
  return stream;
}

/** Node's error codes for a certificate that doesn't chain to a trusted CA. */
const UNTRUSTED = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_UNTRUSTED',
]);

interface NodeTlsError extends Error {
  code?: string;
  /** OpenSSL's reason, for OpenSSL errors: their message is a long trace. */
  reason?: string;
  /** For a certificate that doesn't name the host, the certificate. */
  cert?: { subject?: { CN?: string | string[] }; subjectaltname?: string };
}

/** `ETLS` for a failed handshake, saying what to do about the common causes. */
function handshakeError(
  error: NodeTlsError,
  host: string,
  port: number,
  options: ConnectionOptions,
): AseError {
  let hint = '';
  if (error.code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
    // Node falls back to the CN only for a certificate with no DNS name in
    // its SANs, as ASE certificates often are. Only with the caller's own
    // CA: under the public ones, the CN is whatever the peer's certificate
    // says, not a name to start trusting.
    const cn = error.cert?.subject?.CN;
    const name = Array.isArray(cn) ? cn[0] : cn;
    const dnsNames = error.cert?.subjectaltname?.includes('DNS:') ?? false;
    if (name !== undefined && !dnsNames && options.ca !== undefined) {
      hint =
        `. ASE certificates name the server, not its host: if ${name} is the server you ` +
        `meant, pass tls: { servername: '${name}' }`;
    }
  } else if (error.code !== undefined && UNTRUSTED.has(error.code)) {
    hint = ". Pass the CA certificate that signed the server's as tls.ca";
  } else if (
    error.code === 'ERR_SSL_UNSUPPORTED_PROTOCOL' ||
    error.code === 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION' ||
    error.code === 'ERR_SSL_NO_PROTOCOLS_AVAILABLE'
  ) {
    hint =
      '. The server may speak only TLS 1.0, as ASE 15.7 and 16.0 SP02 do; allow it with ' +
      "tls: { minVersion: 'TLSv1', ciphers: 'DEFAULT@SECLEVEL=0' }";
  } else if (error.code === 'ERR_SSL_WRONG_VERSION_NUMBER') {
    hint = `. The server didn't answer in TLS: is ${port} its SSL port?`;
  }
  return new AseError(
    'ETLS',
    `the TLS handshake with ${host}:${port} failed: ${describe(error)}${hint}`,
    { cause: error },
  );
}

/** An error's message, or OpenSSL's reason for one of its errors: their message is a long trace. */
function describe(error: unknown): string {
  if (error instanceof Error) {
    const { code, reason } = error as NodeTlsError;
    if (reason !== undefined && (code?.startsWith('ERR_SSL_') || code?.startsWith('ERR_OSSL_'))) {
      return reason;
    }
  }
  return errorMessage(error);
}
