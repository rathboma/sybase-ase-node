// The token decoders on hand-made tokens, in both byte orders and at every
// chunk boundary. Layouts: docs/protocol/01 §6.2, 03 §5-7 and §11.1. The
// captures in login-response.test.ts check the same decoders on real data.

import { describe, expect, it } from 'vitest';
import { AseError } from '../../../../src/errors.ts';
import type { ByteOrder } from '../../../../src/protocol/bytes/byte-reader.ts';
import type { ByteWriter } from '../../../../src/protocol/bytes/byte-writer.ts';
import { CapabilityKind } from '../../../../src/protocol/tokens/capability.ts';
import {
  DONE_LENGTH,
  DoneStatus,
  type DoneToken,
  decodeDoneAt,
  hasError,
  hasMore,
  inTransaction,
  isAttentionAck,
  rowCount,
  TranState,
} from '../../../../src/protocol/tokens/done.ts';
import { EedStatus } from '../../../../src/protocol/tokens/eed.ts';
import { EnvChangeType } from '../../../../src/protocol/tokens/envchange.ts';
import { TokenCode, tokenLength } from '../../../../src/protocol/tokens/index.ts';
import {
  type LoginAckToken,
  LoginStatus,
  loginStatus,
} from '../../../../src/protocol/tokens/loginack.ts';
import { MsgId, MsgStatus } from '../../../../src/protocol/tokens/msg.ts';
import {
  type OptionCmdToken,
  OptionCommand,
  SessionOption,
} from '../../../../src/protocol/tokens/optioncmd.ts';
import { ParamStatus } from '../../../../src/protocol/tokens/paramfmt.ts';
import { DataType } from '../../../../src/types/datatypes.ts';
import { parseTokens, text8, text16, tokenBytes } from '../../../helpers/tokens.ts';

const ORDERS: readonly ByteOrder[] = ['le', 'be'];

/** One parameter's entry in a PARAMFMT (narrow) or PARAMFMT2 (wide status). */
function param(
  w: ByteWriter,
  wide: boolean,
  name: string,
  status: number,
  userType: number,
  dataType: number,
  info: (w: ByteWriter) => void = () => {},
): void {
  text8(w, name);
  if (wide) w.u32(status);
  else w.u8(status);
  w.i32(userType).u8(dataType);
  info(w);
  text8(w, '');
}

function expectProtocolError(fn: () => unknown, message: RegExp): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(AseError);
  expect((thrown as AseError).code).toBe('EPROTOCOL');
  expect((thrown as AseError).message).toMatch(message);
}

describe.each(ORDERS)('token decoders (%s)', (order) => {
  const token = (code: number, body?: (w: ByteWriter) => void) => tokenBytes(order, code, body);
  const parse = (...tokens: Buffer[]) => parseTokens(Buffer.concat(tokens), order);

  it('decodes LOGINACK', () => {
    const loginAck = (status: number) =>
      token(TokenCode.LOGINACK, (w) => {
        w.u8(status).bytes(Buffer.from([5, 0, 0, 0]));
        text8(w, 'ASE').bytes(Buffer.from([16, 0, 3, 2]));
      });
    expect(parse(loginAck(5))).toEqual([
      {
        type: 'LOGINACK',
        status: 5,
        tdsVersion: '5.0.0.0',
        programName: 'ASE',
        programVersion: '16.0.3.2',
      },
    ]);
    // The SECSESS_ACK bit is ORed in (LIVE 0x86, 01 §6.2).
    const [failed] = parse(loginAck(0x86)) as LoginAckToken[];
    expect(failed?.status).toBe(0x86);
    expect(failed && loginStatus(failed)).toBe(LoginStatus.FAIL);
  });

  it('decodes ENVCHANGE, keeping every entry and unknown types', () => {
    const envChange = token(TokenCode.ENVCHANGE, (w) => {
      text8(text8(w.u8(EnvChangeType.DATABASE), 'tempdb'), 'master');
      text8(text8(w.u8(EnvChangeType.PACKET_SIZE), '2048'), '');
      text8(text8(w.u8(9), 'new'), 'old');
    });
    expect(parse(envChange)).toEqual([
      {
        type: 'ENVCHANGE',
        changes: [
          { kind: EnvChangeType.DATABASE, newValue: 'tempdb', oldValue: 'master' },
          { kind: EnvChangeType.PACKET_SIZE, newValue: '2048', oldValue: '' },
          { kind: 9, newValue: 'new', oldValue: 'old' },
        ],
      },
    ]);
    expect(parse(token(TokenCode.ENVCHANGE))).toEqual([{ type: 'ENVCHANGE', changes: [] }]);
  });

  it('decodes EED, dropping one trailing newline from the message', () => {
    const eed = (message: string) =>
      token(TokenCode.EED, (w) => {
        text8(w.u32(2601).u8(6).u8(14), '23000');
        text16(w.u8(EedStatus.FOLLOWS).u16(1), message);
        text8(text8(w, 'DB_TEST'), 'p_dup').u16(12);
      });
    expect(parse(eed('Attempt to insert duplicate key row.\n'))).toEqual([
      {
        type: 'EED',
        number: 2601,
        state: 6,
        severity: 14,
        sqlState: '23000',
        status: EedStatus.FOLLOWS,
        tranState: 1,
        message: 'Attempt to insert duplicate key row.',
        server: 'DB_TEST',
        procedure: 'p_dup',
        line: 12,
      },
    ]);
    expect(parse(eed('hello'))).toMatchObject([{ message: 'hello' }]);
    expect(parse(eed('two\n\n'))).toMatchObject([{ message: 'two\n' }]);
    expect(parse(eed(''))).toMatchObject([{ message: '' }]);
  });

  it('decodes the legacy ERROR and INFO messages', () => {
    const legacy = (code: number, number: number, severity: number, message: string) =>
      token(code, (w) => {
        text16(w.u32(number).u8(1).u8(severity), message);
        text8(text8(w, 'DB_TEST'), '').u16(1);
      });
    expect(
      parse(
        legacy(TokenCode.INFO, 5701, 0, "Changed database context to 'master'.\n"),
        legacy(TokenCode.ERROR, 208, 16, 'nosuchtable not found.\n'),
      ),
    ).toEqual([
      {
        type: 'INFO',
        number: 5701,
        state: 1,
        severity: 0,
        message: "Changed database context to 'master'.",
        server: 'DB_TEST',
        procedure: '',
        line: 1,
      },
      {
        type: 'ERROR',
        number: 208,
        state: 1,
        severity: 16,
        message: 'nosuchtable not found.',
        server: 'DB_TEST',
        procedure: '',
        line: 1,
      },
    ]);
  });

  it('decodes DONE, DONEPROC and DONEINPROC', () => {
    const done = (code: number, status: number, tranState: number, count: number) =>
      token(code, (w) => w.u16(status).u16(tranState).i32(count));
    expect(
      parse(
        done(TokenCode.DONEINPROC, 0x0051, TranState.IN_PROGRESS, 3),
        done(TokenCode.DONEPROC, 0x0009, TranState.COMPLETED, -1),
        done(TokenCode.DONE, 0x0000, TranState.COMPLETED, 55),
      ),
    ).toEqual([
      { type: 'DONEINPROC', status: 0x0051, tranState: 1, count: 3 },
      { type: 'DONEPROC', status: 0x0009, tranState: 2, count: -1 },
      { type: 'DONE', status: 0x0000, tranState: 2, count: 55 },
    ]);
  });

  it('decodes CAPABILITY into its masks, in the order sent', () => {
    const request = Buffer.from('000060f98185ea9e6101ffffff96', 'hex');
    const response = Buffer.from('0000000000080000000200000000', 'hex');
    const capability = token(TokenCode.CAPABILITY, (w) => {
      w.u8(CapabilityKind.RESPONSE).u8(response.length).bytes(response);
      w.u8(CapabilityKind.REQUEST).u8(request.length).bytes(request);
    });
    expect(parse(capability)).toEqual([
      {
        type: 'CAPABILITY',
        masks: [
          { kind: CapabilityKind.RESPONSE, mask: response },
          { kind: CapabilityKind.REQUEST, mask: request },
        ],
      },
    ]);
  });

  it('decodes MSG', () => {
    const msg = token(TokenCode.MSG, (w) => w.u8(MsgStatus.HAS_ARGS).u16(MsgId.SEC_ENCRYPT3));
    expect(parse(msg)).toEqual([{ type: 'MSG', status: 1, id: 30 }]);
  });

  it('decodes OPTIONCMD: the INFO that answers a LIST (03 §7.2)', () => {
    // As ASE answered LIST STAT_TIME and LIST TEXTSIZE (LIVE): a boolean, an int in the session byte order.
    const statTime = token(TokenCode.OPTIONCMD, (w) => w.u8(4).u8(3).u8(1).u8(0));
    const textSize = token(TokenCode.OPTIONCMD, (w) => w.u8(4).u8(2).u8(4).i32(32768));
    const [first, second] = parse(statTime, textSize);
    expect(first).toEqual({
      type: 'OPTIONCMD',
      command: OptionCommand.INFO,
      option: SessionOption.STAT_TIME,
      arg: Buffer.from([0]),
    });
    expect(second).toMatchObject({ command: 4, option: 2 });
    const arg = (second as OptionCmdToken).arg;
    expect(order === 'le' ? arg.readInt32LE() : arg.readInt32BE()).toBe(32768);
  });

  it('decodes CONTROL and RETURNSTATUS', () => {
    const control = token(TokenCode.CONTROL, (w) => w.u8(0).u8(2).bytes(Buffer.from('ab')));
    const returnStatus = token(TokenCode.RETURNSTATUS, (w) => w.i32(-6));
    expect(parse(control, returnStatus)).toEqual([
      { type: 'CONTROL', formats: [Buffer.alloc(0), Buffer.from('ab')] },
      { type: 'RETURNSTATUS', value: -6 },
    ]);
  });

  // The key exchange of an encrypted-password login (01 §7.2): the server
  // offers a cipher suite, its public key and a nonce.
  it('decodes the PARAMFMT and PARAMS of the key exchange', () => {
    const key = Buffer.from('-----BEGIN RSA PUBLIC KEY-----\n...\n-----END RSA PUBLIC KEY-----\n');
    const nonce = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
    const format = token(TokenCode.PARAMFMT, (w) => {
      w.u16(3);
      param(w, false, '', 0, 0, DataType.INT4);
      param(w, false, '', 0, 0, DataType.LONGBINARY, (i) => i.u32(426));
      param(w, false, '', 0, 0, DataType.LONGBINARY, (i) => i.u32(32));
    });
    const params = token(TokenCode.PARAMS, (w) => {
      w.i32(1).u32(key.length).bytes(key).u32(nonce.length).bytes(nonce);
    });
    const base = { name: '', status: 0, userType: 0, locale: '' };
    expect(parse(format, params)).toEqual([
      {
        type: 'PARAMFMT',
        params: [
          { ...base, dataType: DataType.INT4 },
          { ...base, dataType: DataType.LONGBINARY, length: 426 },
          { ...base, dataType: DataType.LONGBINARY, length: 32 },
        ],
      },
      { type: 'PARAMS', values: [1, key, nonce] },
    ]);
  });

  it('decodes PARAMFMT2 with its 4-byte status, and every INTN width and NULL', () => {
    const format = token(TokenCode.PARAMFMT2, (w) => {
      w.u16(2);
      param(w, true, '@b', ParamStatus.RETURN, 7, DataType.INTN, (i) => i.u8(4));
      param(w, true, '@c', 0x00010021, 0, DataType.LONGBINARY, (i) => i.u32(255));
    });
    const row = (int: (w: ByteWriter) => void, binary: (w: ByteWriter) => void) =>
      token(TokenCode.PARAMS, (w) => {
        int(w);
        binary(w);
      });
    const nulls = (w: ByteWriter) => w.u8(0);
    const tokens = parse(
      format,
      row(
        (w) => w.u8(1).u8(255),
        (w) => w.u32(2).bytes(Buffer.from([0, 1])),
      ),
      row(
        (w) => w.u8(2).i16(-2),
        (w) => w.u32(0),
      ),
      row(
        (w) => w.u8(4).i32(-2147483648),
        (w) => w.u32(1).u8(0),
      ),
      row(
        (w) => w.u8(8).i64(-(2n ** 63n)),
        (w) => w.u32(0),
      ),
      row(nulls, (w) => w.u32(0)),
    );
    expect(tokens[0]).toEqual({
      type: 'PARAMFMT2',
      params: [
        {
          name: '@b',
          status: ParamStatus.RETURN,
          userType: 7,
          dataType: DataType.INTN,
          length: 4,
          locale: '',
        },
        {
          name: '@c',
          status: 0x00010021,
          userType: 0,
          dataType: DataType.LONGBINARY,
          length: 255,
          locale: '',
        },
      ],
    });
    // One format describes every PARAMS token after it (03 §1.4).
    expect(tokens.slice(1)).toEqual([
      { type: 'PARAMS', values: [255, Buffer.from([0, 1])] },
      { type: 'PARAMS', values: [-2, null] },
      { type: 'PARAMS', values: [-2147483648, Buffer.from([0])] },
      { type: 'PARAMS', values: [-(2n ** 63n), null] },
      { type: 'PARAMS', values: [null, null] },
    ]);
  });

  it('reads the column-status byte when the format asks for one (02 §2.5)', () => {
    const format = token(TokenCode.PARAMFMT, (w) => {
      w.u16(2);
      param(w, false, '', ParamStatus.COLUMN_STATUS, 0, DataType.INTN, (i) => i.u8(4));
      param(w, false, '', ParamStatus.COLUMN_STATUS, 0, DataType.INT4);
    });
    // Status 0x01: NULL, and nothing else follows, not even a length.
    const params = token(TokenCode.PARAMS, (w) => w.u8(0x00).u8(4).i32(42).u8(0x01));
    expect(parse(format, params)[1]).toEqual({ type: 'PARAMS', values: [42, null] });
  });

  it('takes the PARAMS format from the latest PARAMFMT', () => {
    const format = (dataType: number, info?: (w: ByteWriter) => void) =>
      token(TokenCode.PARAMFMT, (w) => param(w.u16(1), false, '', 0, 0, dataType, info));
    const tokens = parse(
      format(DataType.INT4),
      token(TokenCode.PARAMS, (w) => w.i32(7)),
      format(DataType.INTN, (i) => i.u8(1)),
      token(TokenCode.PARAMS, (w) => w.u8(1).u8(8)),
    );
    expect(tokens.filter((t) => t.type === 'PARAMS')).toEqual([
      { type: 'PARAMS', values: [7] },
      { type: 'PARAMS', values: [8] },
    ]);
  });

  it('decodes RETURNVALUE: a name, status, usertype and type info, no locale, then the value', () => {
    const returnValue = (
      name: string,
      status: number,
      userType: number,
      dataType: number,
      rest: (w: ByteWriter) => void,
    ) =>
      token(TokenCode.RETURNVALUE, (w) => {
        text8(w, name).u8(status).i32(userType).u8(dataType);
        rest(w);
      });
    const tokens = parse(
      returnValue('@b', ParamStatus.RETURN, 2, DataType.VARCHAR, (w) => {
        text8(w.u8(255), 'out5');
      }),
      returnValue('', ParamStatus.RETURN, 7, DataType.INT4, (w) => w.i32(-4)),
      returnValue('@n', ParamStatus.RETURN, 28, DataType.NUMN, (w) => w.u8(17).u8(38).u8(0).u8(0)),
      // A format left by the PARAMFMT before it isn't touched.
      token(TokenCode.PARAMFMT, (w) => param(w.u16(1), false, '', 0, 0, DataType.INT4)),
      returnValue('@c', ParamStatus.RETURN, 13, DataType.INTN, (w) => w.u8(4).u8(0)),
      token(TokenCode.PARAMS, (w) => w.i32(9)),
    );
    expect(tokens).toEqual([
      {
        type: 'RETURNVALUE',
        format: {
          name: '@b',
          status: ParamStatus.RETURN,
          userType: 2,
          dataType: DataType.VARCHAR,
          length: 255,
          locale: '',
        },
        value: 'out5',
      },
      {
        type: 'RETURNVALUE',
        format: { name: '', status: 1, userType: 7, dataType: DataType.INT4, locale: '' },
        value: -4,
      },
      {
        type: 'RETURNVALUE',
        format: {
          name: '@n',
          status: 1,
          userType: 28,
          dataType: DataType.NUMN,
          length: 17,
          precision: 38,
          scale: 0,
          locale: '',
        },
        value: null,
      },
      expect.objectContaining({ type: 'PARAMFMT' }),
      {
        type: 'RETURNVALUE',
        format: {
          name: '@c',
          status: 1,
          userType: 13,
          dataType: DataType.INTN,
          length: 4,
          locale: '',
        },
        value: null,
      },
      { type: 'PARAMS', values: [9] },
    ]);
  });

  it('rejects PARAMS with no format before them', () => {
    expectProtocolError(
      () => parse(token(TokenCode.PARAMS, (w) => w.i32(1))),
      /^PARAMS at byte 0: no PARAMFMT or PARAMFMT2 came before it/,
    );
  });

  it('rejects a PARAMFMT with a datatype it has no layout for', () => {
    const format = token(TokenCode.PARAMFMT, (w) => param(w.u16(1), false, '', 0, 0, 0x99));
    expectProtocolError(
      () => parse(format),
      /^PARAMFMT at byte 0: no known type information layout for datatype DATATYPE_0x99$/,
    );
  });

  it('rejects an INTN value of an impossible width', () => {
    const format = token(TokenCode.PARAMFMT, (w) =>
      param(w.u16(1), false, '', 0, 0, DataType.INTN, (i) => i.u8(4)),
    );
    const params = token(TokenCode.PARAMS, (w) => w.u8(3).u8(1).u8(2).u8(3));
    expectProtocolError(
      () => parse(format, params),
      /^PARAMS at byte \d+: an INTN value can't be 3 bytes long$/,
    );
  });

  it('gives the data of a datatype without a decoder (INTERVAL) as raw bytes', () => {
    const format = token(TokenCode.PARAMFMT, (w) =>
      param(w.u16(1), false, '@v', 0, 0, DataType.INTERVAL),
    );
    const params = token(TokenCode.PARAMS, (w) => w.u32(0x0102_0304).u32(0));
    const data = order === 'le' ? '0403020100000000' : '0102030400000000';
    expect(parse(format, params)[1]).toEqual({
      type: 'PARAMS',
      values: [Buffer.from(data, 'hex')],
    });
  });

  it('rejects a value of a datatype with no known value layout', () => {
    const format = token(TokenCode.PARAMFMT, (w) =>
      param(w.u16(1), false, '', 0, 0, DataType.VOID),
    );
    const params = token(TokenCode.PARAMS, (w) => w.u8(0));
    expectProtocolError(
      () => parse(format, params),
      /^PARAMS at byte \d+: no known value layout for datatype VOID \(usertype 0\)$/,
    );
  });

  it('rejects a token whose fields run past its length', () => {
    // An EED cut off after its SQLSTATE.
    const eed = token(TokenCode.EED, (w) => text8(w.u32(1).u8(1).u8(16), '42000'));
    expectProtocolError(() => parse(eed), /^EED at byte 0: its content runs past its/);
  });
});

describe('DONE helpers', () => {
  const done = (status: number, count = 7): DoneToken => ({
    type: 'DONE',
    status,
    tranState: TranState.COMPLETED,
    count,
  });

  it('read the status bits', () => {
    const final = done(DoneStatus.FINAL);
    expect([hasMore(final), hasError(final), inTransaction(final), isAttentionAck(final)]).toEqual([
      false,
      false,
      false,
      false,
    ]);
    const all = done(DoneStatus.MORE | DoneStatus.ERROR | DoneStatus.INXACT | DoneStatus.ATTN);
    expect([hasMore(all), hasError(all), inTransaction(all), isAttentionAck(all)]).toEqual([
      true,
      true,
      true,
      true,
    ]);
    // A DONEINPROC as ASE 16 sends it: MORE | COUNT | EVENT (03 §3.3).
    const inProc = done(0x0051);
    expect([hasMore(inProc), hasError(inProc), inTransaction(inProc)]).toEqual([
      true,
      false,
      false,
    ]);
  });

  it('give a row count only when DONE_COUNT is set', () => {
    expect(rowCount(done(DoneStatus.COUNT, 0))).toBe(0);
    expect(rowCount(done(DoneStatus.MORE | DoneStatus.COUNT, 3))).toBe(3);
    // The count field is stale or the spid without the bit (03 §5.5, 01 §6.2).
    expect(rowCount(done(DoneStatus.FINAL, 55))).toBeUndefined();
  });

  it('decodeDoneAt reads a DONE from exactly its bytes, in either byte order', () => {
    const le = Buffer.from([TokenCode.DONEPROC, 0x21, 0x00, 0x03, 0x00, 0xff, 0xff, 0xff, 0xff]);
    // The token byte and the fixed 8 bytes that tokenLength() gives every DONE code.
    for (const code of [TokenCode.DONE, TokenCode.DONEPROC, TokenCode.DONEINPROC]) {
      expect(tokenLength(code)).toEqual({ kind: 'fixed', size: DONE_LENGTH - 1 });
    }
    expect(decodeDoneAt(le, 'le')).toEqual({
      type: 'DONEPROC',
      status: DoneStatus.ATTN | DoneStatus.MORE,
      tranState: TranState.ABORTED,
      count: -1,
    });
    const be = Buffer.from([TokenCode.DONE, 0x00, 0x20, 0x00, 0x02, 0x00, 0x00, 0x00, 0x05]);
    expect(decodeDoneAt(be, 'be')).toEqual({
      type: 'DONE',
      status: DoneStatus.ATTN,
      tranState: TranState.COMPLETED,
      count: 5,
    });
    // Not a DONE-family token, or not exactly one token's worth.
    expect(decodeDoneAt(Buffer.from([TokenCode.EED, ...le.subarray(1)]), 'le')).toBeUndefined();
    expect(decodeDoneAt(le.subarray(1), 'le')).toBeUndefined();
    expect(decodeDoneAt(Buffer.concat([le, Buffer.from([0])]), 'le')).toBeUndefined();
  });
});

describe('RETURNVALUE from ASE 16.0 (LIVE, a session without WIDETABLE)', () => {
  it('decodes the output parameters of `exec pp 5, @b output, @c = 100 output`', () => {
    // As tools/tdsprobe recorded them, little-endian (03 §3.3).
    const tokens = parseTokens(
      Buffer.from(
        'ac0f00024062010200000027ff046f757435' + 'ac0d0002406301070000003865000000',
        'hex',
      ),
      'le',
    );
    expect(tokens.map((t) => t.type === 'RETURNVALUE' && [t.format.name, t.value])).toEqual([
      ['@b', 'out5'],
      ['@c', 101],
    ]);
  });
});
