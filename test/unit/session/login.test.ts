// What a login response means (docs/protocol/01 §6-7): the captured
// responses, and hand-made ones for the outcomes the captures lack.

import { describe, expect, it } from 'vitest';
import { builtInCharset } from '../../../src/charset/index.ts';
import { AseError, ServerError } from '../../../src/errors.ts';
import { RequestCapability } from '../../../src/protocol/capabilities.ts';
import { PacketType } from '../../../src/protocol/packet.ts';
import type { Token } from '../../../src/protocol/tokens/decoders.ts';
import { DoneStatus, hasError } from '../../../src/protocol/tokens/done.ts';
import { EedStatus } from '../../../src/protocol/tokens/eed.ts';
import { LOGIN_SECSESS_ACK, LoginStatus } from '../../../src/protocol/tokens/loginack.ts';
import { MsgId } from '../../../src/protocol/tokens/msg.ts';
import {
  interpretLoginResponse,
  type LoginOptions,
  logIn,
  passwordChangeSql,
} from '../../../src/session/login.ts';
import { isDone, requestError, serverMessages } from '../../../src/session/messages.ts';
import { loadCapture } from '../../helpers/captures.ts';
import { doneBytes, eedBytes, loginAckBytes, parseMessage } from '../../helpers/tokens.ts';

/** The tokens of the capture's server message `index`. */
function response(file: string, index = 0): Token[] {
  const capture = loadCapture(file);
  const payload = capture.messages.s2c[index]?.payload ?? Buffer.alloc(0);
  return parseMessage([payload], capture.byteOrder);
}

function tokens(...bytes: Buffer[]): Token[] {
  return parseMessage([Buffer.concat(bytes)], 'le');
}

describe('interpretLoginResponse', () => {
  it.each([
    ['isql/select1', 48],
    ['jtds/select1', 119],
    ['jconnect/select1', 139],
    ['ase157/jconnect-select-utf8', 19],
  ])('%s: success, the spid from the final DONE', (file, spid) => {
    const outcome = interpretLoginResponse(response(file));
    expect(outcome.kind).toBe('success');
    if (outcome.kind !== 'success') return;
    expect(outcome.spid).toBe(spid);
    expect(outcome.ack.programName).toBe('ASE');
    expect(outcome.capabilities.request.has(RequestCapability.REQ_LANG)).toBe(true);
    // The environment changes come as information; jTDS gets them as INFO with class 0.
    expect(outcome.messages.length).toBeGreaterThan(0);
    expect(outcome.messages.every((m) => m.severity <= 10)).toBe(true);
  });

  it.each([
    ['isql/encrypted-password', MsgId.SEC_ENCRYPT4],
    ['jconnect/encrypted-password', MsgId.SEC_ENCRYPT3],
    ['ase157/jconnect-encrypted-password', MsgId.SEC_ENCRYPT3],
  ])('%s: a negotiation with the key exchange parameters, then success', (file, msgId) => {
    const outcome = interpretLoginResponse(response(file, 0));
    expect(outcome).toMatchObject({ kind: 'negotiate', msgId });
    if (outcome.kind !== 'negotiate') return;
    const [suite, key, nonce] = outcome.params;
    expect(suite).toBe(1);
    expect((key as Buffer).toString('latin1')).toContain('BEGIN RSA PUBLIC KEY');
    expect((nonce as Buffer).length).toBe(32);
    expect(interpretLoginResponse(response(file, 1)).kind).toBe('success');
  });

  it('a refusal stands for its first error, with every message attached', () => {
    // Hypothetical: ASE sends 4024 as severity 10 (LIVE), which the
    // session test of a refused packet size covers. 1640 is like this.
    const outcome = interpretLoginResponse(
      tokens(
        eedBytes('le', { number: 4024, severity: 16, message: 'The packet size (8192)…' }),
        loginAckBytes('le', LoginStatus.FAIL),
        eedBytes('le', { number: 4002, severity: 14, message: 'Login failed.' }),
        doneBytes('le', DoneStatus.ERROR),
      ),
    );
    expect(outcome.kind).toBe('failure');
    if (outcome.kind !== 'failure') return;
    expect(outcome.error).toBeInstanceOf(ServerError);
    expect(outcome.error).toMatchObject({ code: 'ELOGIN', number: 4024, severity: 16 });
    expect((outcome.error as ServerError).messages.map((m) => m.number)).toEqual([4024, 4002]);
  });

  it('a refusal without a message is a bare ELOGIN', () => {
    const outcome = interpretLoginResponse(
      tokens(loginAckBytes('le', LoginStatus.FAIL), doneBytes('le', DoneStatus.ERROR)),
    );
    expect(outcome.kind === 'failure' && outcome.error).toMatchObject({
      code: 'ELOGIN',
      message: 'the server refused the login',
    });
  });

  it('ignores the SECSESS bit: 0x86 is a refusal', () => {
    const outcome = interpretLoginResponse(
      tokens(loginAckBytes('le', LoginStatus.FAIL | LOGIN_SECSESS_ACK), doneBytes('le')),
    );
    expect(outcome.kind).toBe('failure');
  });

  it('an error message beside LOGINACK(SUCCEED) does not fail the login', () => {
    const outcome = interpretLoginResponse(
      tokens(
        eedBytes('le', { number: 4017, severity: 16, message: 'Neither language…' }),
        loginAckBytes('le', LoginStatus.SUCCEED),
        doneBytes('le', DoneStatus.ERROR, 12),
      ),
    );
    expect(outcome).toMatchObject({ kind: 'success', spid: 12 });
    // No CAPABILITY: nothing granted.
    if (outcome.kind === 'success') expect(outcome.capabilities.request.size).toBe(0);
  });

  it('no LOGINACK: ELOGIN if the server said why, EPROTOCOL otherwise', () => {
    const said = interpretLoginResponse(
      tokens(
        eedBytes('le', { number: 4002, severity: 14, message: 'Login failed.' }),
        doneBytes('le'),
      ),
    );
    expect(said.kind === 'failure' && said.error).toMatchObject({ code: 'ELOGIN', number: 4002 });
    const silent = interpretLoginResponse(tokens(doneBytes('le')));
    expect(silent.kind === 'failure' && silent.error.code).toBe('EPROTOCOL');
  });

  it('an unknown status is EPROTOCOL', () => {
    const outcome = interpretLoginResponse(tokens(loginAckBytes('le', 9), doneBytes('le')));
    expect(outcome.kind === 'failure' && outcome.error).toMatchObject({
      code: 'EPROTOCOL',
      message: 'LOGINACK status 0x9 is unknown',
    });
  });
});

describe('serverMessages', () => {
  it('maps EED, keeping only the fields that say something', () => {
    const [message] = serverMessages(
      tokens(
        eedBytes('le', {
          number: 208,
          severity: 16,
          state: 1,
          message: 'nope not found.',
          sqlState: '42000',
          procedure: 'p',
          line: 3,
        }),
      ),
    );
    expect(message).toEqual({
      number: 208,
      severity: 16,
      state: 1,
      message: 'nope not found.',
      server: 'DB_TEST',
      procedure: 'p',
      line: 3,
      sqlState: '42000',
    });
    const [print] = serverMessages(
      tokens(eedBytes('le', { number: 0, severity: 10, message: 'hi', sqlState: '', server: '' })),
    );
    expect(print).toEqual({ number: 0, severity: 10, state: 1, message: 'hi', line: 0 });
  });

  it('hides EEDs flagged TDS_EED_INFO, which are the library’s business', () => {
    const hidden = eedBytes('le', {
      number: 1,
      severity: 10,
      message: 'x',
      status: EedStatus.INFO,
    });
    expect(serverMessages(tokens(hidden))).toEqual([]);
  });

  it('maps the legacy INFO tokens jTDS gets', () => {
    expect(serverMessages(response('jtds/select1')).map((m) => [m.number, m.severity])).toEqual([
      [5704, 0],
      [5701, 0],
      [5703, 0],
    ]);
  });
});

/** The error a whole response stands for (03 §6.3), as the request path decides it. */
function responseError(response: Token[]): ServerError | undefined {
  const failed = response.some((t) => isDone(t) && hasError(t));
  return requestError(serverMessages(response), failed);
}

describe('requestError, over a whole response', () => {
  it('is the first error-severity message, all messages attached', () => {
    const error = responseError(
      tokens(
        eedBytes('le', { number: 0, severity: 10, message: 'printed' }),
        eedBytes('le', { number: 50000, severity: 16, message: 'raised' }),
        doneBytes('le', DoneStatus.MORE | DoneStatus.ERROR),
        doneBytes('le'),
      ),
    );
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ code: 'ESERVER', number: 50000 });
    expect((error as ServerError).messages).toHaveLength(2);
  });

  it('is a bare ESERVER for a DONE(ERROR) without an error message', () => {
    const error = responseError(tokens(doneBytes('le', DoneStatus.ERROR)));
    expect(error).toBeInstanceOf(AseError);
    expect(error?.code).toBe('ESERVER');
  });

  it('is undefined for a response with information only', () => {
    expect(
      responseError(
        tokens(eedBytes('le', { number: 5701, severity: 10, message: 'x' }), doneBytes('le')),
      ),
    ).toBeUndefined();
  });
});

describe('logIn', () => {
  const options: LoginOptions = {
    encrypted: true,
    passwordEncryption: 'require',
    byteOrder: 'le',
    password: () => Buffer.from('secret'),
  };

  /** An exchange answering with `answers` in turn, recording what was sent. */
  function exchange(...answers: Token[][]) {
    const sent: number[] = [];
    const send = (type: number): Promise<Token[]> => {
      sent.push(type);
      return Promise.resolve(answers.shift() ?? []);
    };
    return { send, sent };
  }

  it('answers a key offer with the encrypted password, the negotiation heard first', async () => {
    const file = 'jconnect/encrypted-password';
    const { send, sent } = exchange(response(file, 0), response(file, 1));
    const heard: number[] = [];
    const outcome = await logIn(send, Buffer.alloc(0), options, (messages) =>
      heard.push(messages.length),
    );
    expect(outcome).toMatchObject({ kind: 'success' });
    expect(sent).toEqual([PacketType.LOGIN, PacketType.NORMAL]);
    expect(heard).toHaveLength(1);
  });

  it('refuses a negotiation for a password sent in clear', async () => {
    const { send } = exchange(response('jconnect/encrypted-password', 0));
    await expect(
      logIn(send, Buffer.alloc(0), { ...options, encrypted: false }, () => {}),
    ).rejects.toMatchObject({ code: 'ELOGIN', message: expect.stringContaining('in clear') });
  });

  it('under prefer, retries in clear for an old scheme, the password unencoded', async () => {
    const offer = response('jconnect/encrypted-password', 0).map((token) =>
      token.type === 'MSG' ? { ...token, id: MsgId.SEC_ENCRYPT2 } : token,
    );
    const { send, sent } = exchange(offer);
    let encoded = false;
    const prefer: LoginOptions = {
      ...options,
      passwordEncryption: 'prefer',
      password: () => {
        encoded = true;
        return Buffer.from('secret');
      },
    };
    await expect(logIn(send, Buffer.alloc(0), prefer, () => {})).resolves.toBe('retryInClear');
    expect(sent).toEqual([PacketType.LOGIN]);
    expect(encoded).toBe(false);
  });

  it('a second negotiation is EPROTOCOL', async () => {
    const offer = response('jconnect/encrypted-password', 0);
    const { send } = exchange(offer, offer);
    await expect(logIn(send, Buffer.alloc(0), options, () => {})).rejects.toMatchObject({
      code: 'EPROTOCOL',
    });
  });

  it('throws the refusal', async () => {
    const { send } = exchange(
      tokens(loginAckBytes('le', LoginStatus.FAIL), doneBytes('le', DoneStatus.ERROR)),
    );
    await expect(logIn(send, Buffer.alloc(0), options, () => {})).rejects.toMatchObject({
      code: 'ELOGIN',
    });
  });
});

describe('passwordChangeSql', () => {
  const utf8 = builtInCharset('utf8');
  const iso1 = builtInCharset('iso_1');
  if (utf8 === undefined || iso1 === undefined) throw new Error('no built-in charsets');

  it('quotes both passwords for sp_password', () => {
    expect(passwordChangeSql("o'ld", 'new', utf8, 'iso_1')).toBe("exec sp_password 'o''ld', 'new'");
  });

  it('refuses a non-ASCII new password the next login could not match', () => {
    expect(() => passwordChangeSql('old', 'névé', utf8, 'iso_1')).toThrow(
      expect.objectContaining({ code: 'ECHARSET' }),
    );
    expect(passwordChangeSql('old', 'névé', iso1, 'iso_1')).toContain('névé');
    expect(passwordChangeSql('old', 'névé', iso1, 'utf8')).toContain('névé');
  });

  it("refuses passwords the session charset can't hold, without quoting them", () => {
    let failure: unknown;
    try {
      passwordChangeSql('old', 'snow☃', iso1, undefined);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: 'ECHARSET' });
    expect((failure as Error).message).not.toContain('snow');
  });
});
