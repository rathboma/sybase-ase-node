// The PARAMFMT, PARAMFMT2 and PARAMS encoders (docs/protocol/03 §2.2,
// §3.2; 02 §3.16): read back by the token decoders at every chunk
// boundary, and compared with what jConnect and jTDS sent for the same
// values (the `prepared` scenario, and jconnect/params, one parameter of
// every type jConnect binds), byte for byte but for the documented
// choices (D37).

import { describe, expect, it } from 'vitest';
import { builtInCharset, type Charset } from '../../../src/charset/index.ts';
import { type ByteOrder, ByteReader } from '../../../src/protocol/bytes/byte-reader.ts';
import { ByteWriter } from '../../../src/protocol/bytes/byte-writer.ts';
import type { Token } from '../../../src/protocol/tokens/decoders.ts';
import { TokenCode } from '../../../src/protocol/tokens/index.ts';
import {
  encodeParamFormat,
  MAX_PARAMS,
  type ParamFormat,
  type ParamFormatToken,
} from '../../../src/protocol/tokens/paramfmt.ts';
import {
  type ParamsToken,
  encodeParams as paramsToken,
} from '../../../src/protocol/tokens/params.ts';
import { createParseContext } from '../../../src/protocol/tokens/token-stream-parser.ts';
import { DataType } from '../../../src/types/datatypes.ts';
import { numericLength } from '../../../src/types/numeric.ts';
import {
  type EncodedParam,
  encodeParams,
  type ParamContext,
  serverHolds,
} from '../../../src/types/param-encoder.ts';
import { sqlTypes as sql } from '../../../src/types/param-types.ts';
import { readValue, type Value, writeValue } from '../../../src/types/values.ts';
import { type Capture, loadCapture } from '../../helpers/captures.ts';
import { parseMessage, parseTokens } from '../../helpers/tokens.ts';

function charset(name: string): Charset {
  const found = builtInCharset(name);
  if (found === undefined) throw new Error(`no charset ${name}`);
  return found;
}

const UTF8 = charset('utf8');
const encodeText = (text: string): Buffer => UTF8.encode(text);

/** A utf8 session on the iso_1 test server. */
function context(order: ByteOrder): ParamContext {
  const server = charset('iso_1');
  return {
    byteOrder: order,
    charset: UTF8,
    serverHolds: (t) => serverHolds(server, t),
    timeZone: 'utc',
  };
}

function encodeAll(values: readonly unknown[], order: ByteOrder): EncodedParam[] {
  return encodeParams(
    values.map((value, i) => ({ name: `@p${i + 1}`, value })),
    context(order),
  );
}

/**
 * PARAMFMT (or PARAMFMT2) then PARAMS, read back at every chunk boundary,
 * or whole: thousands of parameters re-read at each of 100 000 boundaries
 * would take minutes.
 */
function readBack(
  formatBytes: Buffer,
  valuesBytes: Buffer,
  order: ByteOrder,
  { everySplit = true } = {},
): [ParamFormatToken, ParamsToken] {
  const input = Buffer.concat([formatBytes, valuesBytes]);
  const tokens: Token[] = everySplit ? parseTokens(input, order) : parseMessage([input], order);
  expect(tokens.map((t) => t.type)).toEqual([
    formatBytes[0] === TokenCode.PARAMFMT ? 'PARAMFMT' : 'PARAMFMT2',
    'PARAMS',
  ]);
  return tokens as [ParamFormatToken, ParamsToken];
}

describe('encodeParamFormat and encodeParams', () => {
  const VALUES: unknown[] = [
    null,
    true,
    42,
    2 ** 40,
    1.5,
    2n ** 64n - 1n,
    10n ** 30n,
    'hello',
    '中😀',
    'x'.repeat(300),
    Buffer.from('0102', 'hex'),
    new Date(Date.UTC(2026, 9, 12, 13, 14, 15, 123)),
    { type: sql.TinyInt, value: 255 },
    { type: sql.UnsignedInt, value: 1 },
    { type: sql.Real, value: 0.5 },
    { type: sql.Numeric(10, 2), value: '-0.01' },
    { type: sql.Decimal(38, 38), value: '1e-38' },
    { type: sql.Money, value: '1.5' },
    { type: sql.SmallMoney, value: null },
    { type: sql.DateTime, value: '2026-10-12 13:14:15.996' },
    { type: sql.SmallDateTime, value: '2026-10-12 13:14' },
    { type: sql.Date, value: '0001-01-01' },
    { type: sql.Time, value: '13:14:15.996' },
    { type: sql.BigTime, value: '13:14:15.123456' },
    { type: sql.Char(5), value: 'ab' },
    { type: sql.UniChar(3), value: 'ab' },
    { type: sql.Text, value: 'text' },
    { type: sql.UniText, value: null },
    { type: sql.Image, value: Buffer.from([1]) },
    { type: sql.Binary(4), value: Buffer.from([1]) },
    { type: sql.Bit, value: null },
  ];

  it.each<ByteOrder>(['le', 'be'])('read back as they were written (%s)', (order) => {
    const params = encodeAll(VALUES, order);
    const formats = params.map((p) => p.format);
    const formatBytes = encodeParamFormat(formats, order, encodeText);
    expect(formatBytes[0]).toBe(TokenCode.PARAMFMT);
    const [format, values] = readBack(formatBytes, paramsToken(params.map((p) => p.data)), order);
    expect(format.params).toEqual(formats);
    expect(values.values).toEqual(
      params.map((p) => readValue(reader(p.data, order), p.format, createParseContext(order))),
    );
    expect(values.values.slice(0, 9)).toEqual([
      null,
      true,
      42,
      2n ** 40n,
      1.5,
      2n ** 64n - 1n,
      '1000000000000000000000000000000',
      'hello',
      '中😀',
    ]);
  });

  it('reads back BLOBs past 16 384 bytes', () => {
    for (const order of ['le', 'be'] as const) {
      const values = ['y'.repeat(70_000), '中'.repeat(20_000), Buffer.alloc(70_000, 1)];
      const params = encodeAll(values, order);
      expect(params.map((p) => p.format.blobType)).toEqual([3, 5, 4]);
      const formatBytes = encodeParamFormat(
        params.map((p) => p.format),
        order,
        encodeText,
      );
      const [, read] = readBack(formatBytes, paramsToken(params.map((p) => p.data)), order, {
        everySplit: false,
      });
      expect(read.values).toEqual(values);
    }
  });

  it('switches to PARAMFMT2 when PARAMFMT’s u16 length can’t hold the format', () => {
    for (const order of ['le', 'be'] as const) {
      const params = encodeAll(
        Array.from({ length: 5000 }, (_, i) => i),
        order,
      );
      const formats = params.map((p) => p.format);
      const formatBytes = encodeParamFormat(formats, order, encodeText);
      expect(formatBytes[0]).toBe(TokenCode.PARAMFMT2);
      const [format, values] = readBack(
        formatBytes,
        paramsToken(params.map((p) => p.data)),
        order,
        {
          everySplit: false,
        },
      );
      expect(format.params).toEqual(formats);
      expect(values.values).toEqual(Array.from({ length: 5000 }, (_, i) => i));
      // Some 4 000 fit in PARAMFMT's 65 535 bytes.
      expect(encodeParamFormat(formats.slice(0, 4000), order, encodeText)[0]).toBe(
        TokenCode.PARAMFMT,
      );
    }
  });

  it('refuses a format too long for PARAMFMT when PARAMFMT2 isn’t allowed', () => {
    const formats = encodeAll(
      Array.from({ length: 5000 }, (_, i) => i),
      'le',
    ).map((p) => p.format);
    expect(() => encodeParamFormat(formats, 'le', encodeText, false)).toThrow(
      expect.objectContaining({ code: 'EPARAM', message: expect.stringContaining('WIDETABLE') }),
    );
  });

  it('refuses more than 65 535 parameters, and a name over 255 bytes', () => {
    const [one] = encodeAll([1], 'le');
    if (one === undefined) throw new Error('no parameter');
    const many = Array.from({ length: MAX_PARAMS + 1 }, () => one.format);
    expect(() => encodeParamFormat(many, 'le', encodeText)).toThrow(
      expect.objectContaining({ code: 'EPARAM', message: expect.stringContaining('65535') }),
    );
    const named = { ...one.format, name: `@${'n'.repeat(255)}` };
    expect(() => encodeParamFormat([named], 'le', encodeText)).toThrow(
      expect.objectContaining({ code: 'EPARAM' }),
    );
  });

  it('writes the type information of a TEXT format, which the server reads (02 §3.12)', () => {
    const text: ParamFormat = {
      name: '@t',
      status: 0,
      userType: 19,
      dataType: DataType.TEXT,
      length: 100,
      tableName: 't',
      locale: '',
    };
    const formatBytes = encodeParamFormat([text], 'be', encodeText);
    const pointer = new ByteWriter('be').u8(0);
    const [format, values] = readBack(formatBytes, paramsToken([pointer.toBuffer()]), 'be');
    expect(format.params).toEqual([text]);
    expect(values.values).toEqual([null]);
  });
});

describe('writeValue', () => {
  const write = (dataType: number, data: Uint8Array | null) => () =>
    writeValue(new ByteWriter('le'), { dataType, length: 4 }, data);

  it('refuses data its framing can’t carry', () => {
    expect(write(DataType.INT4, Uint8Array.of(1))).toThrow(RangeError);
    expect(write(DataType.BIT, null)).toThrow(RangeError);
    expect(write(DataType.VARCHAR, new Uint8Array(256))).toThrow(RangeError);
    expect(write(DataType.VARCHAR, new Uint8Array(0))).toThrow(RangeError);
    expect(write(DataType.LONGCHAR, new Uint8Array(0))).toThrow(RangeError);
    expect(write(DataType.TEXT, Uint8Array.of(1))).toThrow(RangeError);
    expect(write(0x99, Uint8Array.of(1))).toThrow(RangeError);
  });
});

function reader(data: Uint8Array, order: ByteOrder): ByteReader {
  const r = new ByteReader(order);
  r.push(Buffer.from(data));
  return r;
}

// What jConnect and jTDS sent -----------------------------------------------

interface ParamRequest {
  order: ByteOrder;
  formatBytes: Buffer;
  valuesBytes: Buffer;
  formats: readonly ParamFormat[];
  /** Each parameter's value bytes, as PARAMS frames them. */
  slices: Buffer[];
  values: readonly Value[];
}

/**
 * The `index`th LANGUAGE request with parameters in a capture whose text
 * has `sql` in it, split into its tokens.
 */
function paramRequest(capture: Capture, sql: string, index = 0): ParamRequest {
  const order = capture.byteOrder;
  const requests = capture.messages.c2s.filter(
    (m) => m.payload[0] === TokenCode.LANGUAGE && m.payload[5] === 0x01 && m.payload.includes(sql),
  );
  const payload = requests[index]?.payload;
  if (payload === undefined) throw new Error(`${capture.file}: no request ${index}`);
  const u32 = (at: number) =>
    order === 'le' ? payload.readUInt32LE(at) : payload.readUInt32BE(at);
  const u16 = (at: number) =>
    order === 'le' ? payload.readUInt16LE(at) : payload.readUInt16BE(at);
  const formatAt = 5 + u32(1);
  expect(payload[formatAt]).toBe(TokenCode.PARAMFMT);
  const valuesAt = formatAt + 3 + u16(formatAt + 1);
  const formatBytes = payload.subarray(formatAt, valuesAt);
  const valuesBytes = payload.subarray(valuesAt);
  const [format, values] = readBack(formatBytes, valuesBytes, order);
  // Each value's bytes: what reading it consumed.
  const r = reader(valuesBytes.subarray(1), order);
  const slices = format.params.map((f) => {
    const before = r.available();
    readValue(r, f, createParseContext(order));
    const start = valuesBytes.length - before;
    return valuesBytes.subarray(start, start + before - r.available());
  });
  return { order, formatBytes, valuesBytes, formats: format.params, slices, values: values.values };
}

/** A documented difference: what the driver sends where the reference client sends otherwise. */
type Patch = (format: ParamFormat) => ParamFormat;

/** jConnect declares every NUMN with length 54 (0x36); the driver the length ASE gives the precision. */
const numericLengthPatch: Patch = (f) => ({ ...f, length: numericLength(f.precision ?? 38) });
/** jConnect sometimes sends 0 after BIGDATETIMEN's length; the driver always 6, as every server format has it (02 §2.1). */
const bigDateTimeScale: Patch = (f) => ({ ...f, scale: 6 });
/** jTDS sends a NULL without TDS_PARAM_NULLALLOWED; the driver sets it on every NULL, as jConnect does. */
const nullAllowed: Patch = (f) => ({ ...f, status: 0x20 });

interface Case {
  /** The value given to the driver for the same parameter. */
  value: unknown;
  patch?: Patch;
  /** The value's data differs, by a documented choice: compare the decoded values only. */
  dataDiffers?: string;
}

function compare(request: ParamRequest, cases: readonly Case[]): void {
  const { order } = request;
  // The format writer reproduces the reference client's bytes exactly.
  expect(encodeParamFormat(request.formats, order, encodeText).toString('hex')).toBe(
    request.formatBytes.toString('hex'),
  );
  expect(paramsToken(request.slices).toString('hex')).toBe(request.valuesBytes.toString('hex'));

  const ours = encodeAll(
    cases.map((c) => c.value),
    order,
  );
  expect(ours).toHaveLength(request.formats.length);
  for (const [i, c] of cases.entries()) {
    const theirs = request.formats[i];
    const mine = ours[i];
    if (theirs === undefined || mine === undefined) throw new Error(`parameter ${i}`);
    // The reference clients send unnamed parameters (03 §2.2); the driver names them.
    const expected = { ...(c.patch?.(theirs) ?? theirs), name: mine.format.name };
    expect(mine.format, `parameter ${i + 1}`).toEqual(expected);
    if (c.dataDiffers === undefined) {
      expect(mine.data.toString('hex'), `parameter ${i + 1}`).toBe(
        request.slices[i]?.toString('hex'),
      );
    } else {
      expect(readValue(reader(mine.data, order), mine.format, createParseContext(order))).toEqual(
        request.values[i],
      );
    }
  }
}

describe('against the reference clients’ requests', () => {
  it('jConnect, prepared: int, string, timestamp, BigDecimal, NULL varchar (big-endian)', () => {
    const capture = loadCapture('jconnect/prepared');
    for (const [index, first] of [42, 43].entries()) {
      const request = paramRequest(capture, 'select @p0 as i', index);
      expect(request.values.slice(0, 4)).toEqual([
        first,
        'hello',
        '2026-01-02 03:04:05.123000',
        '-12345.6789',
      ]);
      compare(request, [
        { value: first },
        { value: 'hello' },
        {
          value: { type: sql.BigDateTime, value: '2026-01-02 03:04:05.123' },
          patch: bigDateTimeScale,
        },
        { value: { type: sql.Numeric, value: '-12345.6789' }, patch: numericLengthPatch },
        { value: { type: sql.VarChar, value: null } },
      ]);
    }
  });

  it('jTDS, prepared: the same values, timestamp as DATETIMN, decimal as DECN(38) (little-endian)', () => {
    const capture = loadCapture('jtds/prepared');
    const request = paramRequest(capture, '@P0  as i');
    expect(request.values.slice(0, 4)).toEqual([
      42,
      'hello',
      '2026-01-02 03:04:05.123',
      '-12345.6789',
    ]);
    compare(request, [
      { value: 42 },
      { value: 'hello' },
      { value: { type: sql.DateTime, value: '2026-01-02 03:04:05.123' } },
      {
        value: { type: sql.Decimal(38, 4), value: '-12345.6789' },
        dataDiffers:
          'jTDS sends the shortest magnitude; the driver the length of the precision (02 §3.8)',
      },
      { value: { type: sql.VarChar, value: null }, patch: nullAllowed },
    ]);
  });

  it('jConnect, params: one parameter of every type it binds (big-endian)', () => {
    const request = paramRequest(loadCapture('jconnect/params'), 'select @p0 as ti');
    expect(request.values.slice(9, 13)).toEqual([
      '中é',
      '2026-10-12',
      // A java.sql.Time is sent as a bigdatetime on 1970-01-01.
      '1970-01-01 13:14:15.000000',
      '2026-10-12 13:14:15.123000',
    ]);
    compare(request, [
      { value: { type: sql.TinyInt, value: 7 } },
      { value: { type: sql.SmallInt, value: -2 } },
      { value: 42 },
      { value: 9007199254740993n },
      { value: true },
      { value: 1.5 },
      { value: { type: sql.Real, value: 1.5 } },
      { value: { type: sql.Numeric, value: '-12345.6789' }, patch: numericLengthPatch },
      { value: 'hello' },
      // Not representable in iso_1, so UTF-16, as jConnect sends setNString.
      { value: '中é' },
      { value: { type: sql.Date, value: '2026-10-12' } },
      { value: { type: sql.BigDateTime, value: '1970-01-01 13:14:15' } },
      {
        value: { type: sql.BigDateTime, value: '2026-10-12 13:14:15.123' },
        patch: bigDateTimeScale,
      },
      { value: Buffer.from('0102ff', 'hex') },
      { value: 'a'.repeat(300) },
      { value: Buffer.alloc(300, 0xab) },
      { value: { type: sql.Int, value: null } },
      { value: { type: sql.VarChar, value: null } },
      { value: { type: sql.Numeric(38, 0), value: null }, patch: numericLengthPatch },
      { value: { type: sql.BigDateTime, value: null }, patch: bigDateTimeScale },
      // The driver's NULL with no type is jConnect's NULL VARBINARY.
      { value: null },
    ]);
  });
});
