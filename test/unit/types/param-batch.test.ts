// Rows of parameters for a batched language command (executeMany(),
// docs/protocol/03 §2.1, src/types/param-batch.ts): one format per
// parameter wide enough for every row, each row's data encoded to it, and
// read back through one PARAMFMT by the driver's own decoders, as the
// server reads them, at every chunk boundary and in both byte orders; and
// the EPARAM cases, naming the row and the parameter.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { builtInCharset, type Charset } from '../../../src/charset/index.ts';
import { AseError } from '../../../src/errors.ts';
import type { ByteOrder } from '../../../src/protocol/bytes/byte-reader.ts';
import { encodeLanguageBatch, LanguageStatus } from '../../../src/protocol/requests/language.ts';
import { type ParamFormat, ParamStatus } from '../../../src/protocol/tokens/paramfmt.ts';
import type { ParamsToken } from '../../../src/protocol/tokens/params.ts';
import { DataType } from '../../../src/types/datatypes.ts';
import { encodeParamRows } from '../../../src/types/param-batch.ts';
import type { ParamContext, ParamInput } from '../../../src/types/param-encoder.ts';
import { output, sqlTypes as sql } from '../../../src/types/param-types.ts';
import type { Value } from '../../../src/types/values.ts';
import { splitBatchRequest } from '../../helpers/params.ts';
import { parseTokens } from '../../helpers/tokens.ts';

const ORDERS: readonly ByteOrder[] = ['le', 'be'];

function charset(name: string): Charset {
  const found = builtInCharset(name);
  if (found === undefined) throw new Error(`no charset ${name}`);
  return found;
}

/** A utf8 session on an iso_1 server, as the test server runs. */
function context(order: ByteOrder = 'le'): ParamContext {
  return {
    byteOrder: order,
    charset: charset('utf8'),
    serverCharset: charset('iso_1'),
    timeZone: 'utc',
  };
}

/** Rows of one `?` parameter each. */
function column(values: readonly unknown[]): ParamInput[][] {
  return values.map((value) => [{ name: '@p1', value, label: '?1' }]);
}

interface Decoded {
  readonly formats: readonly ParamFormat[];
  readonly rows: readonly (readonly Value[])[];
}

/**
 * The rows encoded and sent as one batch, read back as the server reads
 * them: the format, then each PARAMS by it. Small messages are parsed at
 * every chunk boundary too.
 */
function roundTrip(rows: readonly (readonly ParamInput[])[], order: ByteOrder = 'le'): Decoded {
  const ctx = context(order);
  const encoded = encodeParamRows(rows, ctx);
  const message = encodeLanguageBatch(
    Buffer.from('insert t values (@p1)'),
    encoded.formats,
    encoded.rows,
    {
      byteOrder: order,
      encodeText: ctx.charset.encode,
      allowWide: true,
    },
  );
  const parts = splitBatchRequest(message, order);
  expect(parts.status).toBe(LanguageStatus.PARAMS | LanguageStatus.BATCH_PARAMS);
  expect(parts.rows).toHaveLength(rows.length);
  const formatAt = 6 + parts.text.length;
  if (message.length < 2048) {
    const tokens = parseTokens(message.subarray(formatAt), order);
    expect(tokens.slice(1).map((t) => (t as ParamsToken).values)).toEqual(parts.rows);
  }
  return { formats: parts.formats, rows: parts.rows };
}

/** One parameter's format and its value in each row. */
function sent(values: readonly unknown[], order: ByteOrder = 'le') {
  const { formats, rows } = roundTrip(column(values), order);
  const format = formats[0] as ParamFormat;
  return { format, values: rows.map((row) => row[0]) };
}

function eparam(rows: readonly (readonly ParamInput[])[], firstRow = 0): string {
  try {
    encodeParamRows(rows, context(), firstRow);
  } catch (error) {
    expect(error).toBeInstanceOf(AseError);
    expect(error).toMatchObject({ code: 'EPARAM' });
    return (error as AseError).message;
  }
  throw new Error('expected EPARAM');
}

describe('encodeParamRows: one format for every row', () => {
  it('values of one format keep it; the format is the one a single value gets', () => {
    for (const order of ORDERS) {
      const { format, values } = sent([1, 2, -3], order);
      expect(format).toMatchObject({ name: '@p1', dataType: DataType.INTN, length: 4, status: 0 });
      expect(values).toEqual([1, 2, -3]);
    }
  });

  it('several parameters: each its own format, the rows in order', () => {
    const rows: ParamInput[][] = [
      [
        { name: '@p1', value: 1, label: '?1' },
        { name: '@p2', value: 'a', label: '?2' },
      ],
      [
        { name: '@p1', value: 2 ** 40, label: '?1' },
        { name: '@p2', value: null, label: '?2' },
      ],
    ];
    const { formats, rows: decoded } = roundTrip(rows);
    expect(formats.map((f) => [f.name, f.dataType, f.length, f.status])).toEqual([
      ['@p1', DataType.INTN, 8, 0],
      ['@p2', DataType.VARCHAR, 255, ParamStatus.NULL_ALLOWED],
    ]);
    expect(decoded).toEqual([
      [1n, 'a'],
      [2n ** 40n, null],
    ]);
  });

  it('an untyped NULL takes the other rows’ format, and the format allows NULL', () => {
    const { format, values } = sent([null, 5, undefined]);
    expect(format).toMatchObject({ dataType: DataType.INTN, length: 4 });
    expect(format.status & ParamStatus.NULL_ALLOWED).toBe(ParamStatus.NULL_ALLOWED);
    expect(values).toEqual([null, 5, null]);
    // Only NULLs: the VARBINARY NULL a single one is.
    expect(sent([null, null]).format).toMatchObject({ dataType: DataType.VARBINARY });
  });

  it('a typed NULL keeps its type, and the others agree with it', () => {
    const { format, values } = sent([{ type: sql.VarChar, value: null }, 'a']);
    expect(format).toMatchObject({ dataType: DataType.VARCHAR, length: 255 });
    expect(values).toEqual([null, 'a']);
  });

  it('integers of several sizes: the smallest integer type that holds them all', () => {
    for (const order of ORDERS) {
      const { format, values } = sent([1, 2 ** 40, -7], order);
      expect(format).toMatchObject({ dataType: DataType.INTN, length: 8 });
      expect(values).toEqual([1n, 2n ** 40n, -7n]);
    }
    expect(
      sent([
        { type: sql.TinyInt, value: 200 },
        { type: sql.SmallInt, value: -2 },
      ]).format,
    ).toMatchObject({ dataType: DataType.INTN, length: 2 });
    // Signed and unsigned 64-bit: NUMN(20, 0) holds both.
    const wide = sent([-1, 2n ** 63n]);
    expect(wide.format).toMatchObject({ dataType: DataType.NUMN, precision: 20, scale: 0 });
    expect(wide.values).toEqual(['-1', '9223372036854775808']);
  });

  it('booleans join integers; a boolean column with a NULL goes as INTN(1), as BIT has no NULL', () => {
    expect(sent([true, false]).format).toMatchObject({ dataType: DataType.BIT });
    const nullable = sent([true, null, false]);
    expect(nullable.format).toMatchObject({ dataType: DataType.INTN, length: 1 });
    expect(nullable.values).toEqual([1, null, 0]);
    expect(sent([true, 300]).values).toEqual([1, 300]);
  });

  it('integers and floats: FLTN(8), if every integer is exact as a double', () => {
    const { format, values } = sent([1, 2.5, 2 ** 40]);
    expect(format).toMatchObject({ dataType: DataType.FLTN, length: 8 });
    expect(values).toEqual([1, 2.5, 2 ** 40]);
    expect(eparam(column([1.5, 2n ** 60n]))).toMatch(
      /^row 1, parameter \?1: .*isn't exact as a float/,
    );
  });

  it('integers too big for 64 bits, with other integers: one NUMN(p, 0)', () => {
    const { format, values } = sent([1, 2n ** 70n, -(2n ** 100n)]);
    expect(format).toMatchObject({ dataType: DataType.NUMN, scale: 0 });
    expect(values).toEqual(['1', String(2n ** 70n), String(-(2n ** 100n))]);
  });

  it("refuses mixes that would change a value: ASE would get what query() wouldn't send", () => {
    // A float next to a numeric: numeric(…, 3) 0.125 into a numeric(10, 2)
    // column is a truncation error where the float would be rounded.
    expect(eparam(column([0.125, { type: sql.Numeric(10, 2), value: '1' }]))).toMatch(
      /^parameter \?1: row 0 sends it as FLTN\(8\) and row 1 as NUMN\(10, 2\).*give the parameter a type/,
    );
    // Numerics of other scales: each is rounded to its own type when encoded.
    expect(
      eparam(
        column([
          { type: sql.Numeric(10, 2), value: '1.239' },
          { type: sql.Numeric(5, 3), value: '1.5' },
        ]),
      ),
    ).toMatch(/row 0 sends it as NUMN\(10, 2\) and row 1 as NUMN\(5, 3\)/);
    expect(eparam(column([1, { type: sql.Decimal(10, 2), value: '3.25' }]))).toMatch(/DECN/);
    // A typed real is rounded to single precision; smalldatetime to the minute.
    expect(eparam(column([{ type: sql.Real, value: 0.1 }, 2.5]))).toMatch(/FLTN\(4\)/);
    expect(
      eparam(
        column([
          { type: sql.SmallDateTime, value: '2026-01-02 03:04:31' },
          { type: sql.DateTime, value: '2026-01-02 03:04:05.5' },
        ]),
      ),
    ).toMatch(/DATETIMN\(4\)/);
    // The same type in every row is fine.
    const same = sent([
      { type: sql.Numeric(10, 2), value: '1.239' },
      { type: sql.Numeric(10, 2), value: 7 },
    ]);
    expect(same.format).toMatchObject({ dataType: DataType.NUMN, precision: 10, scale: 2 });
    expect(same.values).toEqual(['1.24', '7.00']);
  });

  it('money and smallmoney: MONEYN(8)', () => {
    const money = sent([
      { type: sql.SmallMoney, value: 1.5 },
      { type: sql.Money, value: '12345678.1234' },
    ]);
    expect(money.format).toMatchObject({ dataType: DataType.MONEYN, length: 8 });
    expect(money.values).toEqual(['1.5000', '12345678.1234']);
  });

  it('strings: VARCHAR at the longest length, else LONGCHAR', () => {
    const typed = sent([
      { type: sql.Char(3), value: 'abc' },
      { type: sql.VarChar(10), value: 'x' },
    ]);
    expect(typed.format).toMatchObject({ dataType: DataType.VARCHAR, length: 10 });
    expect(
      sent([
        { type: sql.Char(3), value: 'a' },
        { type: sql.Char(5), value: 'b' },
      ]).format,
    ).toMatchObject({ dataType: DataType.CHAR, length: 5 });
    for (const order of ORDERS) {
      const long = 'é'.repeat(200); // 400 bytes in utf8
      const { format, values } = sent(['a', long, null], order);
      expect(format).toMatchObject({ dataType: DataType.LONGCHAR, length: 0x7fff_ffff });
      expect(values).toEqual(['a', long, null]);
    }
  });

  it('strings, one the server’s charset can’t hold: all of them as UTF-16', () => {
    for (const order of ORDERS) {
      const { format, values } = sent(['a', '日本', 'x'.repeat(300), null], order);
      expect(format).toMatchObject({ dataType: DataType.LONGBINARY, userType: 35 });
      expect(values).toEqual(['a', '日本', 'x'.repeat(300), null]);
    }
  });

  it('binaries: VARBINARY at the longest length, else LONGBINARY, the same bytes', () => {
    const { format, values } = sent([Buffer.of(1), Buffer.alloc(300, 2), null]);
    expect(format).toMatchObject({ dataType: DataType.LONGBINARY, userType: 0 });
    expect(values).toEqual([Buffer.of(1), Buffer.alloc(300, 2), null]);
    expect(
      sent([{ type: sql.Binary(2), value: Buffer.of(1, 2) }, Buffer.of(3)]).format,
    ).toMatchObject({ dataType: DataType.VARBINARY, length: 255 });
  });

  it('values of no common format are EPARAM, naming the parameter and both rows', () => {
    const message = eparam(column(['x', 'y', 5]));
    expect(message).toMatch(/^parameter \?1: row 0 sends it as VARCHAR and row 2 as INTN\(4\)/);
    expect(message).toMatch(/give the parameter a type/);
    expect(eparam(column([new Date(0), 'x']))).toMatch(/BIGDATETIMEN and row 1 as VARCHAR/);
    expect(eparam(column([Buffer.of(1), 'x']))).toMatch(/^parameter \?1: /);
    expect(eparam(column([1.5, { type: sql.Money, value: 1 }]))).toMatch(/^parameter \?1: /);
    // Typed alike, they go.
    expect(
      sent([
        { type: sql.VarChar, value: '5' },
        { type: sql.VarChar, value: 'x' },
      ]).values,
    ).toEqual(['5', 'x']);
  });

  it('a BLOB (over 16 384 bytes, text, image) is EPARAM: ASE aborts such a batch (16817)', () => {
    const message = eparam(column(['a', 'x'.repeat(20_000)]));
    expect(message).toMatch(/^row 1, parameter \?1: it would be sent as a BLOB/);
    expect(message).toMatch(/16817/);
    expect(eparam(column([{ type: sql.Text, value: 'a' }]))).toMatch(/^row 0, parameter \?1: /);
    expect(eparam(column([Buffer.alloc(16_385)]))).toMatch(/^row 0, /);
    // 16 384 bytes is still LONGCHAR.
    expect(sent(['a', 'x'.repeat(16_384)]).format).toMatchObject({ dataType: DataType.LONGCHAR });
  });

  it('a value that can’t be sent is EPARAM, naming the row (counted from firstRow) and the parameter', () => {
    expect(eparam(column([1, Number.NaN]))).toMatch(/^row 1, parameter \?1: /);
    expect(eparam(column([1, { type: sql.TinyInt, value: 256 }]), 100)).toMatch(
      /^row 101, parameter \?1: /,
    );
    expect(eparam(column([output(sql.Int)]))).toMatch(/^row 0, parameter \?1: output parameters/);
  });

  it('no rows: nothing', () => {
    expect(encodeParamRows([], context())).toEqual({ formats: [], rows: [], nullNumeric: [] });
  });

  it('property: integers, floats and NULLs in any mix read back as what was given', () => {
    const value = fc.oneof(
      fc.integer(),
      fc.maxSafeInteger(),
      fc.double({ noNaN: true, noDefaultInfinity: true }),
      fc.constant(null),
    );
    fc.assert(
      fc.property(
        fc.array(value, { minLength: 1, maxLength: 20 }),
        fc.constantFrom(...ORDERS),
        (values, order) => {
          const { rows } = roundTrip(column(values), order);
          // -0 is 0 as an integer, -0 as a float: compared as numbers.
          const plain = (v: unknown) => (typeof v === 'bigint' ? Number(v) : v === 0 ? 0 : v);
          expect(rows.map((row) => plain(row[0]))).toEqual(values.map(plain));
        },
      ),
      { numRuns: 300 },
    );
  });

  it('property: strings of any length up to LONGCHAR’s, ASCII or not, read back whole', () => {
    const text = fc.oneof(
      fc.string({ maxLength: 300 }),
      fc.string({ unit: 'grapheme', maxLength: 40 }),
    );
    fc.assert(
      fc.property(fc.array(fc.option(text), { minLength: 1, maxLength: 8 }), (values) => {
        const { rows } = roundTrip(column(values));
        // ASE has no empty string: '' goes as ' ' (02 §3.9).
        expect(rows.map((row) => row[0])).toEqual(values.map((v) => (v === '' ? ' ' : v)));
      }),
      { numRuns: 200 },
    );
  });
});
