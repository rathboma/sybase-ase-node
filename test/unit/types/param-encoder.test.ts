// The parameter encoders (docs/protocol/02-datatypes.md §3.16, D37): the
// TDS type each JS value goes as, inferred or given, and its bytes, on the
// golden vectors of 02 Appendix A in both byte orders; every encoded value
// read back by the value decoders (src/types/values.ts) at every chunk
// boundary; the rounding ASE applies (LIVE); the EPARAM cases; and
// property tests over the integer, decimal, date and text ranges.
// test/unit/protocol/params.test.ts holds the tokens against jConnect's
// and jTDS's requests.

import { isDeepStrictEqual } from 'node:util';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { builtInCharset, type Charset } from '../../../src/charset/index.ts';
import { AseError } from '../../../src/errors.ts';
import { type ByteOrder, ByteReader } from '../../../src/protocol/bytes/byte-reader.ts';
import { ByteWriter } from '../../../src/protocol/bytes/byte-writer.ts';
import { type ParamFormat, ParamStatus } from '../../../src/protocol/tokens/paramfmt.ts';
import type { ColumnFormat } from '../../../src/protocol/tokens/rowfmt.ts';
import { createParseContext } from '../../../src/protocol/tokens/token-stream-parser.ts';
import { checkGranted } from '../../../src/session/encode.ts';
import { type ColumnMetadata, columnMetadata } from '../../../src/types/column-metadata.ts';
import { DataType } from '../../../src/types/datatypes.ts';
import { BLOB_CHUNK } from '../../../src/types/lob.ts';
import {
  type EncodedParam,
  encodeParam,
  encodeParams,
  LONG_PARAM_MAX,
  type ParamContext,
  snapshotParam,
} from '../../../src/types/param-encoder.ts';
import { output, sqlTypes as sql } from '../../../src/types/param-types.ts';
import { readValue, type Value } from '../../../src/types/values.ts';
import { parseAllSplits } from '../../helpers/chunked.ts';

const ORDERS: readonly ByteOrder[] = ['le', 'be'];

function charset(name: string): Charset {
  const found = builtInCharset(name);
  if (found === undefined) throw new Error(`no charset ${name}`);
  return found;
}

/** A utf8 session on an iso_1 server, as the test server runs. */
function context(order: ByteOrder = 'le', options: Partial<ParamContext> = {}): ParamContext {
  return {
    byteOrder: order,
    charset: charset('utf8'),
    serverCharset: charset('iso_1'),
    timeZone: 'utc',
    ...options,
  };
}

const encode = (value: unknown, order: ByteOrder = 'le', options?: Partial<ParamContext>) =>
  encodeParam('@p1', value, context(order, options));

/**
 * Values up to this size are read back at every chunk boundary. Beyond it
 * that costs seconds (each split re-reads the whole value), so a large
 * value is read whole and split at a spread of points: the framing is the
 * same code whatever the size, and the small vectors split everywhere.
 */
const EVERY_SPLIT_MAX = 4096;
const SAMPLED_SPLITS = 64;

/** Reads an encoded parameter's value back with the value decoders, at every chunk boundary or a sample of them. */
function expectParamError(fn: () => unknown, message: RegExp): void {
  expect(fn).toThrow(
    expect.objectContaining({ code: 'EPARAM', message: expect.stringMatching(message) }),
  );
}

function decodeBack(param: EncodedParam, order: ByteOrder): Value {
  const read = (chunks: readonly Buffer[]): Value => {
    const reader = new ByteReader(order);
    for (const chunk of chunks) reader.push(chunk);
    const value = readValue(reader, param.format, createParseContext(order));
    expect(reader.available()).toBe(0);
    return value;
  };
  const { data } = param;
  if (data.length <= EVERY_SPLIT_MAX) return parseAllSplits(data, read);
  const whole = read([data]);
  const step = Math.ceil(data.length / SAMPLED_SPLITS);
  for (let at = 1; at < data.length; at += step) {
    for (const split of [at, at + 1, at + 4]) {
      if (split >= data.length) continue;
      const chunks = [Buffer.from(data.subarray(0, split)), Buffer.from(data.subarray(split))];
      const value = read(chunks);
      // Node's comparison first: Vitest's walks a Buffer byte by byte (test/helpers/chunked.ts).
      if (!isDeepStrictEqual(value, whole)) {
        expect(value, `split at byte ${split} of ${data.length}`).toEqual(whole);
      }
    }
  }
  return whole;
}

function bytes(write: (w: ByteWriter) => void, order: ByteOrder): Buffer {
  const w = new ByteWriter(order);
  write(w);
  return Buffer.from(w.toBuffer());
}

interface Vector {
  name: string;
  /** The parameter: a plain value, or a typed one. */
  value: unknown;
  /** What the format must hold. */
  format: {
    dataType: number;
    length?: number;
    precision?: number;
    scale?: number;
    blobType?: number;
    userType?: number;
    status?: number;
  };
  /** The value as PARAMS carries it, length prefix included, in either byte order. */
  write: (w: ByteWriter) => void;
  /** The same bytes from a little-endian session: 02 Appendix A, where it has them. */
  le?: string;
  /** What the decoders read back, by the default mapping. */
  decoded: Value;
}

const LONG = 0x7fff_ffff;
const NULL_ALLOWED = ParamStatus.NULL_ALLOWED;

/** UTF-16 code units in the writer's order. */
const utf16 = (w: ByteWriter, text: string): ByteWriter => {
  for (let i = 0; i < text.length; i++) w.u16(text.charCodeAt(i));
  return w;
};

/** A BLOB with one data chunk (high bit set) and the terminator (02 §3.13). */
const blobData =
  (data: (w: ByteWriter) => void, length: number) =>
  (w: ByteWriter): void => {
    w.u8(0)
      .u16(0)
      .u32(0x8000_0000 + length);
    data(w);
    w.u32(0);
  };

const INFERRED: Vector[] = [
  {
    name: 'null',
    value: null,
    format: { dataType: DataType.VARBINARY, length: 255, status: NULL_ALLOWED, userType: 0 },
    write: (w) => w.u8(0),
    le: '00',
    decoded: null,
  },
  {
    name: 'undefined',
    value: undefined,
    format: { dataType: DataType.VARBINARY, length: 255, status: NULL_ALLOWED },
    write: (w) => w.u8(0),
    decoded: null,
  },
  {
    name: 'true',
    value: true,
    format: { dataType: DataType.BIT, status: 0 },
    write: (w) => w.u8(1),
    le: '01',
    decoded: true,
  },
  {
    name: 'false',
    value: false,
    format: { dataType: DataType.BIT },
    write: (w) => w.u8(0),
    decoded: false,
  },
  {
    name: 'int32 number',
    value: 16909060,
    format: { dataType: DataType.INTN, length: 4 },
    write: (w) => w.u8(4).i32(16909060),
    le: '0404030201',
    decoded: 16909060,
  },
  {
    name: 'int32 min',
    value: -(2 ** 31),
    format: { dataType: DataType.INTN, length: 4 },
    write: (w) => w.u8(4).i32(-(2 ** 31)),
    decoded: -(2 ** 31),
  },
  {
    name: '-0',
    value: -0,
    format: { dataType: DataType.INTN, length: 4 },
    write: (w) => w.u8(4).i32(0),
    decoded: 0,
  },
  {
    name: 'int32 max + 1',
    value: 2 ** 31,
    format: { dataType: DataType.INTN, length: 8 },
    write: (w) => w.u8(8).i64(2n ** 31n),
    decoded: 2n ** 31n,
  },
  {
    name: 'largest safe integer',
    value: Number.MAX_SAFE_INTEGER,
    format: { dataType: DataType.INTN, length: 8 },
    write: (w) => w.u8(8).i64(BigInt(Number.MAX_SAFE_INTEGER)),
    decoded: BigInt(Number.MAX_SAFE_INTEGER),
  },
  {
    name: 'integer past 2^53',
    value: 2 ** 60,
    format: { dataType: DataType.FLTN, length: 8 },
    write: (w) => w.u8(8).f64(2 ** 60),
    decoded: 2 ** 60,
  },
  {
    name: 'float -2.25',
    value: -2.25,
    format: { dataType: DataType.FLTN, length: 8 },
    write: (w) => w.u8(8).f64(-2.25),
    le: '0800000000000002c0',
    decoded: -2.25,
  },
  {
    name: 'bigint',
    value: 0x0102030405060708n,
    format: { dataType: DataType.INTN, length: 8 },
    write: (w) => w.u8(8).i64(0x0102030405060708n),
    le: '080807060504030201',
    decoded: 0x0102030405060708n,
  },
  {
    name: 'bigint int64 min',
    value: -(2n ** 63n),
    format: { dataType: DataType.INTN, length: 8 },
    write: (w) => w.u8(8).i64(-(2n ** 63n)),
    decoded: -(2n ** 63n),
  },
  {
    name: 'bigint uint64 max',
    value: 2n ** 64n - 1n,
    format: { dataType: DataType.UINTN, length: 8 },
    write: (w) => w.u8(8).u64(2n ** 64n - 1n),
    le: '08ffffffffffffffff',
    decoded: 2n ** 64n - 1n,
  },
  {
    name: 'bigint past uint64',
    value: 10n ** 38n - 1n,
    format: { dataType: DataType.NUMN, length: 17, precision: 38, scale: 0 },
    write: (w) =>
      w
        .u8(17)
        .u8(0)
        .bigUintBE(10n ** 38n - 1n, 16),
    le: '11004b3b4ca85a86c47a098a223fffffffff',
    decoded: '99999999999999999999999999999999999999',
  },
  {
    name: 'bigint below int64',
    value: -(2n ** 63n) - 1n,
    format: { dataType: DataType.NUMN, length: 9, precision: 19, scale: 0 },
    write: (w) =>
      w
        .u8(9)
        .u8(1)
        .bigUintBE(2n ** 63n + 1n, 8),
    decoded: '-9223372036854775809',
  },
  {
    name: 'string',
    value: 'hello',
    format: { dataType: DataType.VARCHAR, length: 255, userType: 0 },
    write: (w) => w.u8(5).bytes(Buffer.from('hello')),
    le: '0568656c6c6f',
    decoded: 'hello',
  },
  {
    name: "'' as one space",
    value: '',
    format: { dataType: DataType.VARCHAR, length: 255 },
    write: (w) => w.u8(1).u8(0x20),
    le: '0120',
    decoded: ' ',
  },
  {
    name: 'string the server charset holds, in the session charset',
    value: 'café',
    format: { dataType: DataType.VARCHAR, length: 255 },
    write: (w) => w.u8(5).bytes(Buffer.from('café', 'utf8')),
    le: '05636166c3a9',
    decoded: 'café',
  },
  {
    name: 'string the server charset lacks, as univarchar',
    value: '中éa',
    format: { dataType: DataType.LONGBINARY, length: LONG, userType: 35 },
    write: (w) => utf16(w.u32(6), '中éa'),
    le: '060000002d4ee9006100',
    decoded: '中éa',
  },
  {
    name: 'emoji as a surrogate pair',
    value: '😀',
    format: { dataType: DataType.LONGBINARY, length: LONG, userType: 35 },
    write: (w) => utf16(w.u32(4), '😀'),
    le: '040000003dd800de',
    decoded: '😀',
  },
  {
    name: 'string of 255 bytes',
    value: 'x'.repeat(255),
    format: { dataType: DataType.VARCHAR, length: 255 },
    write: (w) => w.u8(255).bytes(Buffer.alloc(255, 'x')),
    decoded: 'x'.repeat(255),
  },
  {
    name: 'string of 256 bytes',
    value: 'x'.repeat(256),
    format: { dataType: DataType.LONGCHAR, length: LONG },
    write: (w) => w.u32(256).bytes(Buffer.alloc(256, 'x')),
    decoded: 'x'.repeat(256),
  },
  {
    name: 'string of 16 384 bytes',
    value: 'y'.repeat(LONG_PARAM_MAX),
    format: { dataType: DataType.LONGCHAR, length: LONG },
    write: (w) => w.u32(LONG_PARAM_MAX).bytes(Buffer.alloc(LONG_PARAM_MAX, 'y')),
    decoded: 'y'.repeat(LONG_PARAM_MAX),
  },
  {
    name: 'bytes',
    value: Buffer.from('0102ff', 'hex'),
    format: { dataType: DataType.VARBINARY, length: 255, userType: 0 },
    write: (w) => w.u8(3).bytes(Buffer.from('0102ff', 'hex')),
    le: '030102ff',
    decoded: Buffer.from('0102ff', 'hex'),
  },
  {
    name: 'a Uint8Array',
    value: Uint8Array.of(9),
    format: { dataType: DataType.VARBINARY, length: 255 },
    write: (w) => w.u8(1).u8(9),
    decoded: Buffer.from([9]),
  },
  {
    name: 'empty bytes as 0x00',
    value: Buffer.alloc(0),
    format: { dataType: DataType.VARBINARY, length: 255 },
    write: (w) => w.u8(1).u8(0),
    le: '0100',
    decoded: Buffer.from([0]),
  },
  {
    name: '256 bytes',
    value: Buffer.alloc(256, 0xab),
    format: { dataType: DataType.LONGBINARY, length: LONG, userType: 0 },
    write: (w) => w.u32(256).bytes(Buffer.alloc(256, 0xab)),
    decoded: Buffer.alloc(256, 0xab),
  },
  {
    name: 'Date',
    value: new Date(Date.UTC(2026, 9, 12, 13, 14, 15, 123)),
    format: { dataType: DataType.BIGDATETIMEN, length: 8, scale: 6 },
    write: (w) => w.u8(8).u64(0x00e33a66229d3a00n - 456n),
    decoded: '2026-10-12 13:14:15.123000',
  },
];

const TYPED: Vector[] = [
  {
    name: 'tinyint 255',
    value: { type: sql.TinyInt, value: 255 },
    format: { dataType: DataType.INTN, length: 1 },
    write: (w) => w.u8(1).u8(255),
    le: '01ff',
    decoded: 255,
  },
  {
    name: 'smallint -2',
    value: { type: sql.SmallInt, value: -2 },
    format: { dataType: DataType.INTN, length: 2 },
    write: (w) => w.u8(2).i16(-2),
    le: '02feff',
    decoded: -2,
  },
  {
    name: "int '-5' by name",
    value: { type: 'int', value: '-5' },
    format: { dataType: DataType.INTN, length: 4 },
    write: (w) => w.u8(4).i32(-5),
    decoded: -5,
  },
  {
    name: 'bigint from a number',
    value: { type: sql.BigInt, value: 1 },
    format: { dataType: DataType.INTN, length: 8 },
    write: (w) => w.u8(8).i64(1n),
    decoded: 1n,
  },
  {
    name: 'unsigned smallint 65535',
    value: { type: sql.UnsignedSmallInt, value: 65535 },
    format: { dataType: DataType.UINTN, length: 2 },
    write: (w) => w.u8(2).u16(65535),
    le: '02ffff',
    decoded: 65535,
  },
  {
    name: 'unsigned int 2^32-1',
    value: { type: sql.UnsignedInt, value: 2 ** 32 - 1 },
    format: { dataType: DataType.UINTN, length: 4 },
    write: (w) => w.u8(4).u32(2 ** 32 - 1),
    decoded: 2 ** 32 - 1,
  },
  {
    name: 'unsigned bigint from a string',
    value: { type: sql.UnsignedBigInt, value: '18446744073709551615' },
    format: { dataType: DataType.UINTN, length: 8 },
    write: (w) => w.u8(8).u64(2n ** 64n - 1n),
    decoded: 2n ** 64n - 1n,
  },
  {
    name: 'real 1.5',
    value: { type: sql.Real, value: 1.5 },
    format: { dataType: DataType.FLTN, length: 4 },
    write: (w) => w.u8(4).f32(1.5),
    le: '040000c03f',
    decoded: 1.5,
  },
  {
    name: "float '-2.25'",
    value: { type: sql.Float, value: '-2.25' },
    format: { dataType: DataType.FLTN, length: 8 },
    write: (w) => w.u8(8).f64(-2.25),
    decoded: -2.25,
  },
  {
    name: 'bit 1',
    value: { type: sql.Bit, value: 1 },
    format: { dataType: DataType.BIT },
    write: (w) => w.u8(1),
    decoded: true,
  },
  {
    name: 'bit NULL as INTN(1)',
    value: { type: sql.Bit, value: null },
    format: { dataType: DataType.INTN, length: 1, status: NULL_ALLOWED },
    write: (w) => w.u8(0),
    decoded: null,
  },
  {
    name: 'money 123456.7891',
    value: { type: sql.Money, value: '123456.7891' },
    format: { dataType: DataType.MONEYN, length: 8 },
    write: (w) => w.u8(8).i32(0).u32(1234567891),
    le: '0800000000d3029649',
    decoded: '123456.7891',
  },
  {
    name: 'money min',
    value: { type: sql.Money, value: '-922337203685477.5808' },
    format: { dataType: DataType.MONEYN, length: 8 },
    write: (w) =>
      w
        .u8(8)
        .i32(-(2 ** 31))
        .u32(0),
    le: '080000008000000000',
    decoded: '-922337203685477.5808',
  },
  {
    name: 'money -5.0001',
    value: { type: sql.Money, value: -5.0001 },
    format: { dataType: DataType.MONEYN, length: 8 },
    write: (w) => w.u8(8).i32(-1).u32(0xffff3caf),
    le: '08ffffffffaf3cffff',
    decoded: '-5.0001',
  },
  {
    name: 'smallmoney -1.0001',
    value: { type: sql.SmallMoney, value: '-1.0001' },
    format: { dataType: DataType.MONEYN, length: 4 },
    write: (w) => w.u8(4).i32(-10001),
    le: '04efd8ffff',
    decoded: '-1.0001',
  },
  {
    name: 'datetime 2026-10-12 13:14:15.996',
    value: { type: sql.DateTime, value: '2026-10-12 13:14:15.996' },
    format: { dataType: DataType.DATETIMN, length: 8 },
    write: (w) => w.u8(8).i32(46305).u32(14296799),
    le: '08e1b40000df26da00',
    decoded: '2026-10-12 13:14:15.996',
  },
  {
    name: 'datetime 1753-01-01',
    value: { type: sql.DateTime, value: '1753-01-01' },
    format: { dataType: DataType.DATETIMN, length: 8 },
    write: (w) => w.u8(8).i32(-53690).u32(0),
    le: '08462effff00000000',
    decoded: '1753-01-01 00:00:00.000',
  },
  {
    name: 'datetime 1899-12-31 23:59:59.996',
    value: { type: sql.DateTime, value: '1899-12-31T23:59:59.996' },
    format: { dataType: DataType.DATETIMN, length: 8 },
    write: (w) => w.u8(8).i32(-1).u32(25919999),
    le: '08ffffffffff818b01',
    decoded: '1899-12-31 23:59:59.996',
  },
  {
    name: 'smalldatetime 2026-10-12 13:14',
    value: { type: sql.SmallDateTime, value: '2026-10-12 13:14' },
    format: { dataType: DataType.DATETIMN, length: 4 },
    write: (w) => w.u8(4).u16(46305).u16(794),
    le: '04e1b41a03',
    decoded: '2026-10-12 13:14:00',
  },
  {
    name: 'smalldatetime 2079-06-06 23:59',
    value: { type: sql.SmallDateTime, value: '2079-06-06 23:59:29.999' },
    format: { dataType: DataType.DATETIMN, length: 4 },
    write: (w) => w.u8(4).u16(65535).u16(1439),
    le: '04ffff9f05',
    decoded: '2079-06-06 23:59:00',
  },
  {
    name: 'date 2026-10-12',
    value: { type: sql.Date, value: '2026-10-12' },
    format: { dataType: DataType.DATEN, length: 4 },
    write: (w) => w.u8(4).i32(46305),
    le: '04e1b40000',
    decoded: '2026-10-12',
  },
  {
    name: 'date 0001-01-01',
    value: { type: sql.Date, value: '0001-01-01' },
    format: { dataType: DataType.DATEN, length: 4 },
    write: (w) => w.u8(4).i32(-693595),
    le: '04a56af5ff',
    decoded: '0001-01-01',
  },
  {
    name: 'date 9999-12-31',
    value: { type: sql.Date, value: '9999-12-31' },
    format: { dataType: DataType.DATEN, length: 4 },
    write: (w) => w.u8(4).i32(2958463),
    le: '047f242d00',
    decoded: '9999-12-31',
  },
  {
    name: 'time 13:14:15.996',
    value: { type: sql.Time, value: '13:14:15.996' },
    format: { dataType: DataType.TIMEN, length: 4 },
    write: (w) => w.u8(4).i32(14296799),
    le: '04df26da00',
    decoded: '13:14:15.996',
  },
  {
    name: 'bigdatetime 2026-10-12 13:14:15.123456',
    value: { type: sql.BigDateTime, value: '2026-10-12 13:14:15.123456' },
    format: { dataType: DataType.BIGDATETIMEN, length: 8, scale: 6 },
    write: (w) => w.u8(8).u64(0x00e33a66229d3a00n),
    le: '08003a9d22663ae300',
    decoded: '2026-10-12 13:14:15.123456',
  },
  {
    name: 'bigdatetime 0001-01-01 00:00:00.000001',
    value: { type: sql.BigDateTime, value: '0001-01-01 00:00:00.000001' },
    format: { dataType: DataType.BIGDATETIMEN, length: 8, scale: 6 },
    write: (w) => w.u8(8).u64(31_622_400_000_001n),
    le: '080140eba9c21c0000',
    decoded: '0001-01-01 00:00:00.000001',
  },
  {
    name: 'bigdatetime 9999-12-31 23:59:59.999999',
    value: { type: sql.BigDateTime, value: '9999-12-31 23:59:59.999999' },
    format: { dataType: DataType.BIGDATETIMEN, length: 8, scale: 6 },
    write: (w) => w.u8(8).u64(0x046120ce758a5fffn),
    le: '08ff5f8a75ce206104',
    decoded: '9999-12-31 23:59:59.999999',
  },
  {
    name: 'bigtime 13:14:15.123456',
    value: { type: sql.BigTime, value: '13:14:15.123456' },
    format: { dataType: DataType.BIGTIMEN, length: 8, scale: 6 },
    write: (w) => w.u8(8).u64(0x0000000b18777a00n),
    le: '08007a77180b000000',
    decoded: '13:14:15.123456',
  },
  {
    name: 'numeric(10,2) 12345678.90',
    value: { type: sql.Numeric(10, 2), value: '12345678.90' },
    format: { dataType: DataType.NUMN, length: 6, precision: 10, scale: 2 },
    write: (w) => w.u8(6).u8(0).bigUintBE(1234567890n, 5),
    le: '060000499602d2',
    decoded: '12345678.90',
  },
  {
    name: 'numeric(10,2) -0.01',
    value: { type: sql.Numeric(10, 2), value: -0.01 },
    format: { dataType: DataType.NUMN, length: 6, precision: 10, scale: 2 },
    write: (w) => w.u8(6).u8(1).bigUintBE(1n, 5),
    le: '06010000000001',
    decoded: '-0.01',
  },
  {
    name: 'numeric 9, its own precision',
    value: { type: sql.Numeric, value: 9 },
    format: { dataType: DataType.NUMN, length: 2, precision: 1, scale: 0 },
    write: (w) => w.u8(2).u8(0).u8(9),
    le: '020009',
    decoded: '9',
  },
  {
    name: 'decimal(38,0) 10^38-1',
    value: { type: sql.Decimal(38, 0), value: 10n ** 38n - 1n },
    format: { dataType: DataType.DECN, length: 17, precision: 38, scale: 0 },
    write: (w) =>
      w
        .u8(17)
        .u8(0)
        .bigUintBE(10n ** 38n - 1n, 16),
    le: '11004b3b4ca85a86c47a098a223fffffffff',
    decoded: '99999999999999999999999999999999999999',
  },
  {
    name: 'numeric(5,5) 0.12345',
    value: { type: 'numeric', precision: 5, scale: 5, value: '.12345' },
    format: { dataType: DataType.NUMN, length: 4, precision: 5, scale: 5 },
    write: (w) => w.u8(4).u8(0).bigUintBE(12345n, 3),
    le: '0400003039',
    decoded: '0.12345',
  },
  {
    name: 'numeric(38,38) 1e-38',
    value: { type: sql.Numeric(38, 38), value: '1e-38' },
    format: { dataType: DataType.NUMN, length: 17, precision: 38, scale: 38 },
    write: (w) => w.u8(17).u8(0).bigUintBE(1n, 16),
    le: `1100${'00'.repeat(15)}01`,
    decoded: `0.${'0'.repeat(37)}1`,
  },
  {
    name: 'decimal of its own precision and scale, as jConnect sends a BigDecimal',
    value: { type: sql.Decimal, value: '-12345.6789' },
    format: { dataType: DataType.DECN, length: 5, precision: 9, scale: 4 },
    write: (w) => w.u8(5).u8(1).bigUintBE(123456789n, 4),
    le: '0501075bcd15',
    decoded: '-12345.6789',
  },
  {
    name: 'char(5)',
    value: { type: sql.Char(5), value: 'ab' },
    format: { dataType: DataType.CHAR, length: 5 },
    write: (w) => w.u8(2).bytes(Buffer.from('ab')),
    le: '026162',
    decoded: 'ab',
  },
  {
    name: 'varchar(1000) holds the declared length',
    value: { type: sql.VarChar(1000), value: 'ab' },
    format: { dataType: DataType.LONGCHAR, length: 1000 },
    write: (w) => w.u32(2).bytes(Buffer.from('ab')),
    decoded: 'ab',
  },
  {
    name: 'varchar(3) makes room for a longer value',
    value: { type: sql.VarChar(3), value: 'abcde' },
    format: { dataType: DataType.VARCHAR, length: 5 },
    write: (w) => w.u8(5).bytes(Buffer.from('abcde')),
    decoded: 'abcde',
  },
  {
    name: 'varchar NULL',
    value: { type: sql.VarChar, value: null },
    format: { dataType: DataType.VARCHAR, length: 255, status: NULL_ALLOWED },
    write: (w) => w.u8(0),
    decoded: null,
  },
  {
    name: 'univarchar from a Latin string',
    value: { type: sql.UniVarChar, value: 'ab' },
    format: { dataType: DataType.LONGBINARY, length: LONG, userType: 35 },
    write: (w) => utf16(w.u32(4), 'ab'),
    decoded: 'ab',
  },
  {
    name: 'unichar(4): characters, two bytes each',
    value: { type: sql.UniChar(4), value: 'ab' },
    format: { dataType: DataType.LONGBINARY, length: 8, userType: 34 },
    write: (w) => utf16(w.u32(4), 'ab'),
    decoded: 'ab',
  },
  {
    name: 'text, as a BLOB of blob type 3',
    value: { type: sql.Text, value: 'hello' },
    format: { dataType: DataType.BLOB, blobType: 3 },
    write: blobData((w) => w.bytes(Buffer.from('hello')), 5),
    le: '0000000500008068656c6c6f00000000',
    decoded: 'hello',
  },
  {
    name: 'unitext, as a BLOB of blob type 5',
    value: { type: sql.UniText, value: '中😀' },
    format: { dataType: DataType.BLOB, blobType: 5 },
    write: blobData((w) => utf16(w, '中😀'), 6),
    decoded: '中😀',
  },
  {
    name: 'image, as a BLOB of blob type 4',
    value: { type: sql.Image, value: Buffer.from('0102', 'hex') },
    format: { dataType: DataType.BLOB, blobType: 4 },
    write: blobData((w) => w.bytes(Buffer.from('0102', 'hex')), 2),
    decoded: Buffer.from('0102', 'hex'),
  },
  {
    name: 'text NULL: no chunks',
    value: { type: sql.Text, value: null },
    format: { dataType: DataType.BLOB, blobType: 3, status: NULL_ALLOWED },
    write: (w) => w.u8(0).u16(0).u32(0),
    le: '00000000000000',
    decoded: null,
  },
  {
    name: 'binary(4)',
    value: { type: sql.Binary(4), value: Buffer.from([1]) },
    format: { dataType: DataType.BINARY, length: 4 },
    write: (w) => w.u8(1).u8(1),
    le: '0101',
    decoded: Buffer.from([1]),
  },
  {
    name: 'varbinary(1000)',
    value: { type: sql.VarBinary(1000), value: Buffer.from([1]) },
    format: { dataType: DataType.LONGBINARY, length: 1000, userType: 0 },
    write: (w) => w.u32(1).u8(1),
    decoded: Buffer.from([1]),
  },
  {
    name: 'an uncalled factory: its value decides',
    value: { type: sql.VarBinary, value: Buffer.from([1]) },
    format: { dataType: DataType.VARBINARY, length: 255 },
    write: (w) => w.u8(1).u8(1),
    decoded: Buffer.from([1]),
  },
  {
    name: 'a type object, as column metadata has it',
    value: { type: { type: 'smallint' }, value: 7 },
    format: { dataType: DataType.INTN, length: 2 },
    write: (w) => w.u8(2).i16(7),
    decoded: 7,
  },
];

describe.each([
  ['inferred', INFERRED],
  ['typed', TYPED],
])('%s parameters', (_, vectors) => {
  it.each(ORDERS)('match the golden bytes and read back (%s)', (order) => {
    for (const vector of vectors) {
      const param = encode(vector.value, order);
      const { status = vector.decoded === null ? NULL_ALLOWED : 0, userType = 0 } = vector.format;
      expect(param.format, vector.name).toEqual(
        expect.objectContaining({ ...vector.format, status, userType, name: '@p1', locale: '' }),
      );
      expect(param.data.toString('hex'), vector.name).toBe(
        bytes(vector.write, order).toString('hex'),
      );
      if (order === 'le' && vector.le !== undefined) {
        expect(param.data.toString('hex'), vector.name).toBe(vector.le);
      }
      expect(decodeBack(param, order), vector.name).toEqual(vector.decoded);
    }
  });
});

describe('inference', () => {
  it('sends a string the session charset lacks as UTF-16, whatever the server holds', () => {
    // An iso_1 session (the server refused utf8, say): no 中 to send.
    // An iso_1 session on a utf8 server (charset: 'iso_1'): no 中 to send.
    const param = encode('中', 'le', { charset: charset('iso_1'), serverCharset: charset('utf8') });
    expect(param.format).toMatchObject({ dataType: DataType.LONGBINARY, userType: 35 });
    expect(decodeBack(param, 'le')).toBe('中');
  });

  it('sends a string as VARCHAR in the session charset when the server holds it', () => {
    const param = encode('é', 'le', { charset: charset('cp850') });
    expect(param.format).toMatchObject({ dataType: DataType.VARCHAR });
    expect(param.data).toEqual(Buffer.from([1, 0x82]));
  });

  it('sends a string the server charset lacks as UTF-16, ASCII only when it is unknown', () => {
    const unknown = { serverCharset: undefined };
    expect(encode('€').format).toMatchObject({ dataType: DataType.LONGBINARY, userType: 35 });
    expect(encode('é', 'le', unknown).format).toMatchObject({ userType: 35 });
    expect(encode('abc ~', 'le', unknown).format).toMatchObject({ dataType: DataType.VARCHAR });
    expect(encode('中😀', 'le', { serverCharset: charset('utf8') }).format.dataType).toBe(
      DataType.VARCHAR,
    );
  });

  it('sends a Date by its local fields under timeZone local', () => {
    const date = new Date(2026, 9, 12, 13, 14, 15, 123);
    const param = encode(date, 'le', { timeZone: 'local' });
    expect(decodeBack(param, 'le')).toBe('2026-10-12 13:14:15.123000');
  });

  it('sends a typed value of undefined as NULL', () => {
    const param = encode({ type: sql.Int, value: undefined });
    expect(param.format).toMatchObject({ dataType: DataType.INTN, status: NULL_ALLOWED });
    expect(param.data).toEqual(Buffer.from([0]));
  });

  it('marks an output parameter', () => {
    expect(encode({ type: sql.Int, value: 1, output: true }).format.status).toBe(
      ParamStatus.RETURN,
    );
    expect(encode({ type: sql.Int, value: null, output: true }).format.status).toBe(
      ParamStatus.RETURN | NULL_ALLOWED,
    );
    expect(encode(output(sql.Int)).format.status).toBe(ParamStatus.RETURN | NULL_ALLOWED);
    expect(encode({ type: sql.Int, value: 1, output: false }).format.status).toBe(0);
  });

  it('refuses a text, unitext or image output: it comes back as a LOB locator (LIVE)', () => {
    for (const type of [sql.Text, sql.UniText, sql.Image]) {
      expectParamError(() => encode(output(type)), /output parameter comes back as a LOB locator/);
    }
  });

  it("refuses an output that isn't a boolean", () => {
    expectParamError(
      () => encode({ type: sql.Int, value: 1, output: 'yes' }),
      /output is true or false, not the string "yes"/,
    );
  });

  // The declared size bounds what an output returns (LIVE, 03 §3.2).
  it('declares a char or binary output without a length at the longest: LONGCHAR, LONGBINARY', () => {
    const LONGEST = 0x7fff_ffff;
    const cases: [unknown, number, number][] = [
      [output(sql.VarChar), DataType.LONGCHAR, LONGEST],
      [output(sql.Char), DataType.LONGCHAR, LONGEST],
      [output(sql.VarChar, 'in'), DataType.LONGCHAR, LONGEST],
      [output(sql.VarBinary), DataType.LONGBINARY, LONGEST],
      [output(sql.Binary, Buffer.from('in')), DataType.LONGBINARY, LONGEST],
      [output(sql.UniVarChar), DataType.LONGBINARY, LONGEST],
      // Given, it's kept: the caller asks for what the procedure declares.
      [output(sql.VarChar(255)), DataType.VARCHAR, 255],
      [output(sql.VarChar(20), 'in'), DataType.VARCHAR, 20],
      [output(sql.VarChar(300)), DataType.LONGCHAR, 300],
      [output(sql.VarBinary(4)), DataType.VARBINARY, 4],
      [output(sql.UniVarChar(10)), DataType.LONGBINARY, 20],
    ];
    for (const [value, dataType, length] of cases) {
      const param = encode(value);
      expect(param.format, JSON.stringify(value)).toMatchObject({ dataType, length });
      expect(param.format.status & ParamStatus.RETURN).toBe(ParamStatus.RETURN);
    }
    // An input keeps its own: VARCHAR(255).
    expect(encode({ type: sql.VarChar, value: null }).format).toMatchObject({
      dataType: DataType.VARCHAR,
      length: 255,
    });
    expect(decodeBack(encode(output(sql.VarChar, 'in')), 'le')).toBe('in');
  });

  it('starts a bit output at 0 without a value: a bit is never NULL (LIVE: 245)', () => {
    for (const value of [output(sql.Bit), { type: sql.Bit, value: undefined, output: true }]) {
      const param = encode(value);
      expect(param.format).toMatchObject({ dataType: DataType.BIT, status: ParamStatus.RETURN });
      expect(decodeBack(param, 'le')).toBe(false);
    }
    expect(decodeBack(encode(output(sql.Bit, true)), 'le')).toBe(true);
    // An input bit's NULL is still INTN(1) NULL, as `select ?` takes it.
    expect(encode({ type: sql.Bit, value: null }).format).toMatchObject({
      dataType: DataType.INTN,
      length: 1,
    });
  });

  // ASE 16.0 misreads a named numeric parameter of another size than the
  // procedure's: wrong values, a dead server task (LIVE, 03 §3.2).
  it('in a procedure call, refuses a numeric or decimal without its precision, input or output', () => {
    const call = { rpc: true };
    const refused: unknown[] = [
      { type: sql.Decimal, value: '1.5' },
      { type: sql.Numeric(), value: null },
      { type: 'numeric', value: 1 },
      { type: 'decimal', scale: 2, value: '1.50' },
      output(sql.Decimal),
      output(sql.Numeric, '1.50'),
      // A bigint past 64 bits would go as NUMN at its own precision.
      2n ** 70n,
    ];
    for (const value of refused) {
      expectParamError(
        () => encode(value, 'le', call),
        /parameter of a procedure call needs the precision and scale the procedure declares/,
      );
    }
    const kept: [unknown, number, number][] = [
      [{ type: sql.Decimal(10, 2), value: '1.5' }, 10, 2],
      [{ type: sql.Numeric(10), value: 7 }, 10, 0],
      [{ type: 'decimal', precision: 12, scale: 4, value: null }, 12, 4],
      [output(sql.Decimal(10, 2)), 10, 2],
      [output(sql.Numeric(5), 3), 5, 0],
    ];
    for (const [value, precision, scale] of kept) {
      expect(encode(value, 'le', call).format, JSON.stringify(value)).toMatchObject({
        precision,
        scale,
      });
    }
    // Other types keep their inference in a call; a language command, its own size.
    expect(encode(1.5, 'le', call).format.dataType).toBe(DataType.FLTN);
    expect(encode(2n ** 63n, 'le', call).format.dataType).toBe(DataType.UINTN);
    expect(encode({ type: sql.Decimal, value: '1.5' }).format).toMatchObject({
      precision: 2,
      scale: 1,
    });
    expect(encode(2n ** 70n).format.dataType).toBe(DataType.NUMN);
  });
});

describe('BLOB usertypes', () => {
  // A procedure call needs the LOB type's usertype on a BLOB, a language
  // command 0: each refuses the other's (LIVE, 3805 and 3811).
  const big = 'x'.repeat(LONG_PARAM_MAX + 1);
  const cases: [string, unknown, number, number][] = [
    ['a long string', big, 3, 19],
    ['text', { type: sql.Text, value: 'short' }, 3, 19],
    ['text NULL', { type: sql.Text, value: null }, 3, 19],
    ["text the server's charset can't hold", { type: sql.Text, value: '中' }, 5, 36],
    ['unitext', { type: sql.UniText, value: 'a' }, 5, 36],
    ['a long binary', Buffer.alloc(LONG_PARAM_MAX + 1), 4, 20],
    ['image', { type: sql.Image, value: Buffer.from('a') }, 4, 20],
  ];

  it.each(cases)(
    '%s: the LOB usertype in a procedure call, 0 in a language command',
    (_, value, blobType, userType) => {
      const call = encode(value, 'le', { rpc: true });
      expect(call.format).toMatchObject({ dataType: DataType.BLOB, blobType, userType });
      const language = encode(value, 'le', { rpc: false });
      expect(language.format).toMatchObject({ dataType: DataType.BLOB, blobType, userType: 0 });
      expect(call.data).toEqual(language.data);
    },
  );

  it('leaves the usertypes of other types alone in a call', () => {
    expect(encode('中', 'le', { rpc: true }).format.userType).toBe(35);
    expect(encode(1, 'le', { rpc: true }).format.userType).toBe(0);
  });
});

describe('large values', () => {
  it('sends a string over 16 384 bytes as a BLOB of blob type 3, in chunks', () => {
    const text = 'z'.repeat(70_000);
    const param = encode(text);
    expect(param.format).toMatchObject({ dataType: DataType.BLOB, blobType: 3, classId: '' });
    expect(blobChunks(param.data)).toEqual([BLOB_CHUNK, BLOB_CHUNK, 70_000 - 2 * BLOB_CHUNK]);
    expect(decodeBack(param, 'le')).toBe(text);
  });

  it('sends UTF-16 over 16 384 bytes as a BLOB of blob type 5, never splitting a code unit', () => {
    const text = '中'.repeat(20_000);
    for (const order of ORDERS) {
      const param = encode(text, order);
      expect(param.format).toMatchObject({ dataType: DataType.BLOB, blobType: 5 });
      expect(blobChunks(param.data, order).every((n) => n % 2 === 0)).toBe(true);
      expect(decodeBack(param, order)).toBe(text);
    }
  });

  it('sends bytes over 16 384 as a BLOB of blob type 4', () => {
    const data = Buffer.alloc(LONG_PARAM_MAX + 1, 7);
    const param = encode(data);
    expect(param.format).toMatchObject({ dataType: DataType.BLOB, blobType: 4 });
    expect(decodeBack(param, 'le')).toEqual(data);
  });

  it('sends 16 384 bytes as LONGBINARY, the most the server keeps', () => {
    expect(encode(Buffer.alloc(LONG_PARAM_MAX)).format.dataType).toBe(DataType.LONGBINARY);
    expect(encode('中'.repeat(LONG_PARAM_MAX / 2)).format.dataType).toBe(DataType.LONGBINARY);
  });
});

/** The data lengths of a BLOB value's chunks, checking each has the high bit and the terminator follows. */
function blobChunks(data: Buffer, order: ByteOrder = 'le'): number[] {
  const reader = new ByteReader(order);
  reader.push(data);
  reader.skip(3);
  const lengths: number[] = [];
  for (;;) {
    const header = reader.u32();
    if (header === 0) break;
    expect(header & 0x8000_0000).not.toBe(0);
    const length = header & 0x7fff_ffff;
    lengths.push(length);
    reader.skip(length);
  }
  expect(reader.available()).toBe(0);
  return lengths;
}

describe('rounding, as ASE rounds (LIVE)', () => {
  const read = (value: unknown): Value => decodeBack(encode(value), 'le');

  it('datetime: to the ms, then to the nearest tick, never into the next second', () => {
    const at = (time: string) => read({ type: sql.DateTime, value: `2026-01-01 ${time}` });
    expect(at('00:00:00.001')).toBe('2026-01-01 00:00:00.000');
    expect(at('00:00:00.002')).toBe('2026-01-01 00:00:00.003');
    expect(at('00:00:00.005')).toBe('2026-01-01 00:00:00.006');
    expect(at('00:00:00.004999')).toBe('2026-01-01 00:00:00.003');
    expect(at('00:00:00.998')).toBe('2026-01-01 00:00:00.996');
    expect(at('23:59:59.999')).toBe('2026-01-01 23:59:59.996');
    expect(read({ type: sql.Time, value: '23:59:59.999999' })).toBe('23:59:59.996');
  });

  it('datetime: every millisecond the decoder gives comes back as its tick', () => {
    for (let ticks = 0; ticks < 300; ticks++) {
      const ms = Math.floor((ticks * 10) / 3);
      const text = `13:14:15.${String(ms).padStart(3, '0')}`;
      expect(read({ type: sql.Time, value: text })).toBe(text);
    }
  });

  it('smalldatetime: to the nearest minute, half a minute up, into the next day', () => {
    const at = (value: string) => read({ type: sql.SmallDateTime, value });
    expect(at('2026-01-01 10:00:29.999999')).toBe('2026-01-01 10:00:00');
    expect(at('2026-01-01 10:00:30')).toBe('2026-01-01 10:01:00');
    expect(at('2026-01-01 23:59:30')).toBe('2026-01-02 00:00:00');
  });

  it('money and decimals: half away from zero', () => {
    expect(read({ type: sql.Money, value: '1.23455' })).toBe('1.2346');
    expect(read({ type: sql.Money, value: -1.23455 })).toBe('-1.2346');
    expect(read({ type: sql.SmallMoney, value: '1.00005' })).toBe('1.0001');
    expect(read({ type: sql.Numeric(4, 2), value: '1.235' })).toBe('1.24');
    expect(read({ type: sql.Numeric(4, 2), value: '-1.235' })).toBe('-1.24');
    expect(read({ type: sql.Numeric(4, 2), value: '1.2349' })).toBe('1.23');
    expect(read({ type: sql.Numeric(3, 0), value: '2.5' })).toBe('3');
    expect(read({ type: sql.Numeric(3, 0), value: -2.5 })).toBe('-3');
    expect(read({ type: sql.Numeric(3, 1), value: '-0.04' })).toBe('0.0');
    expect(read({ type: sql.Decimal(10, 2), value: 0.1 + 0.2 })).toBe('0.30');
  });

  it('numeric(p) is numeric(p, 0), as in SQL', () => {
    expect(read({ type: sql.Numeric(10), value: 1.5 })).toBe('2');
    expect(read({ type: 'numeric', precision: 5, value: '0.000001' })).toBe('0');
    const param = encode({ type: sql.Decimal(5), value: '12.5' });
    expect(param.format).toMatchObject({ precision: 5, scale: 0 });
  });

  it('a float takes any exponent', () => {
    expect(read({ type: sql.Float, value: '1e-400' })).toBe(0);
    expect(read({ type: sql.Float, value: '-2.5E3' })).toBe(-2500);
  });

  it('numbers become the decimal they print as, exponent or not', () => {
    expect(read({ type: sql.Numeric, value: 1e21 })).toBe('1000000000000000000000');
    expect(read({ type: sql.Numeric, value: 1.5e-7 })).toBe('0.00000015');
    expect(read({ type: sql.Numeric, value: '-1.50E+2' })).toBe('-150');
    expect(read({ type: sql.Numeric(5, 2), value: '1e2' })).toBe('100.00');
  });
});

describe('values a type can’t hold are EPARAM', () => {
  const CASES: [string, unknown][] = [
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['an object', { a: 1 }],
    ['an array', [1]],
    ['a Map', new Map()],
    ['a symbol', Symbol('x')],
    ['a function', () => 1],
    ['bigint 10^38', 10n ** 38n],
    ['int from a fraction', { type: sql.Int, value: 1.5 }],
    ['int from a word', { type: sql.Int, value: 'abc' }],
    ['int out of range', { type: sql.Int, value: 2 ** 31 }],
    ['tinyint -1', { type: sql.TinyInt, value: -1 }],
    ['tinyint 256', { type: sql.TinyInt, value: 256 }],
    ['unsigned int -1', { type: sql.UnsignedInt, value: -1n }],
    ['real overflowing', { type: sql.Real, value: 1e39 }],
    ['float NaN', { type: sql.Float, value: Number.NaN }],
    ['float from a word', { type: sql.Float, value: 'abc' }],
    ['bit 2', { type: sql.Bit, value: 2 }],
    ["bit 'true'", { type: sql.Bit, value: 'true' }],
    ['numeric(4,2) 123.45', { type: sql.Numeric(4, 2), value: '123.45' }],
    ['numeric(4,2) rounding past its precision', { type: sql.Numeric(4, 2), value: '99.995' }],
    ['numeric with 39 fraction digits', { type: sql.Numeric, value: '1e-39' }],
    ['numeric with 39 digits', { type: sql.Numeric, value: '1'.repeat(39) }],
    ['numeric from a word', { type: sql.Numeric, value: 'twelve' }],
    ['numeric from a spaced string', { type: sql.Numeric, value: ' 1' }],
    ['numeric Infinity', { type: sql.Numeric, value: Number.POSITIVE_INFINITY }],
    ['money past its max', { type: sql.Money, value: '922337203685477.5808' }],
    ['smallmoney past its max', { type: sql.SmallMoney, value: 214748.3648 }],
    ['datetime before 1753', { type: sql.DateTime, value: '1752-12-31 23:59:59' }],
    ['datetime of an invalid Date', { type: sql.DateTime, value: new Date(Number.NaN) }],
    ['datetime from a number', { type: sql.DateTime, value: 0 }],
    ['datetime with a time zone', { type: sql.DateTime, value: '2026-01-01T10:00:00Z' }],
    ['datetime with an offset', { type: sql.DateTime, value: '2026-01-01 10:00+01:00' }],
    ['datetime on February 30', { type: sql.DateTime, value: '2026-02-30' }],
    ['datetime in month 13', { type: sql.DateTime, value: '2026-13-01' }],
    ['datetime at 24:00', { type: sql.DateTime, value: '2026-01-01 24:00' }],
    [
      'datetime with 7 fraction digits',
      { type: sql.DateTime, value: '2026-01-01 00:00:00.1234567' },
    ],
    ['date 0000-12-31', { type: sql.Date, value: '0000-12-31' }],
    ['date of a Date in year 10000', { type: sql.Date, value: new Date('+010000-01-01') }],
    ['bigdatetime before year 1', { type: sql.BigDateTime, value: new Date('-000001-01-01') }],
    ['smalldatetime before 1900', { type: sql.SmallDateTime, value: '1899-12-31 23:59' }],
    ['smalldatetime rounding past 2079', { type: sql.SmallDateTime, value: '2079-06-06 23:59:30' }],
    ['time from a word', { type: sql.Time, value: 'noon' }],
    ['time at 25:00', { type: sql.Time, value: '25:00' }],
    ['varchar from a number', { type: sql.VarChar, value: 42 }],
    ['varbinary from a string', { type: sql.VarBinary, value: '0x01' }],
    ['image from an array', { type: sql.Image, value: [1, 2] }],
    ['an unknown type', { type: 'json', value: 1 }],
    ['xml', { type: 'xml', value: '<a/>' }],
    ['a type that is no string or object', { type: 42, value: 1 }],
    ['a function that is no type', { type: () => sql.Int, value: 1 }],
    ['a length on int', { type: 'int', length: 4, value: 1 }],
    ['a precision on varchar', { type: 'varchar', precision: 3, value: 'a' }],
    ['precision 39', { type: 'numeric', precision: 39, value: 1 }],
    ['scale above precision', { type: 'numeric', precision: 5, scale: 6, value: 1 }],
    ['length 0', { type: 'varchar', length: 0, value: 'a' }],
  ];

  it.each(CASES)('%s', (_, value) => {
    expect(() => encode(value)).toThrow(
      expect.objectContaining({ name: 'AseError', code: 'EPARAM' }),
    );
  });

  it('says which value and type in the message', () => {
    expect(() => encode({ type: sql.TinyInt, value: 256 })).toThrow(
      "256 is out of tinyint's range, 0 to 255",
    );
    expect(() => encode({ type: sql.Int, value: 'abc' })).toThrow(
      `the string "abc" can't be a int: it takes an integer`,
    );
    expect(() => encode({ type: sql.Numeric(4, 2), value: '123.45' })).toThrow(
      '123.45 has too many digits for numeric(4, 2), which holds 4',
    );
    expect(() => encode(new Map())).toThrow("an object (Map) can't be sent as a parameter");
  });
});

describe('text the session charset can’t hold is ECHARSET', () => {
  it('for a lone surrogate', () => {
    expect(() => encode('a\ud800')).toThrow(expect.objectContaining({ code: 'ECHARSET' }));
    expect(() => encode({ type: sql.UniVarChar, value: '\udc00' })).toThrow(
      'U+DC00, a lone surrogate',
    );
  });

  it('for an explicit varchar the session charset lacks', () => {
    expect(() =>
      encode({ type: sql.VarChar, value: '中' }, 'le', { charset: charset('iso_1') }),
    ).toThrow(expect.objectContaining({ code: 'ECHARSET' }));
  });
});

describe('encodeParams', () => {
  it('encodes each parameter under its name', () => {
    const params = encodeParams(
      [
        { name: '@p1', value: 1 },
        { name: '@p2', value: 'a' },
      ],
      context(),
    );
    expect(params.map((p) => [p.format.name, p.format.dataType])).toEqual([
      ['@p1', DataType.INTN],
      ['@p2', DataType.VARCHAR],
    ]);
  });

  it('names the parameter in an error, keeping its code', () => {
    const run = (value: unknown, label?: string) => () =>
      encodeParams([{ name: '@p2', value, ...(label !== undefined && { label }) }], context());
    expect(run(Number.NaN, '?2')).toThrow('parameter ?2: NaN');
    expect(run(Number.NaN)).toThrow('parameter @p2: NaN');
    expect(run('a\ud800')).toThrow(expect.objectContaining({ code: 'ECHARSET' }));
    try {
      run(Number.NaN)();
    } catch (error) {
      expect(error).toBeInstanceOf(AseError);
      expect((error as AseError).cause).toBeInstanceOf(AseError);
    }
  });
});

describe('char data and the server charset (LIVE)', () => {
  const utf8OnIso1 = context('le');
  const iso1OnUtf8 = context('le', { charset: charset('iso_1'), serverCharset: charset('utf8') });
  const sameCharset = context('le', { charset: charset('iso_1') });
  const unknownServer = context('le', { serverCharset: undefined });
  const latin1 = (text: string) => Buffer.from(text, 'latin1');
  /** A BLOB value's data, chunks joined. */
  const blobBytes = (param: EncodedParam): Buffer => {
    const reader = new ByteReader('le');
    reader.push(param.data);
    reader.skip(3);
    const parts: Buffer[] = [];
    for (let header = reader.u32(); header !== 0; header = reader.u32()) {
      parts.push(reader.bytes(header & 0x7fff_ffff));
    }
    return Buffer.concat(parts);
  };

  it('counts LONGCHAR’s 16 384 bytes in the server charset, where the server cuts it', () => {
    // 20 000 bytes of UTF-8, 10 000 of iso_1: it fits.
    const fits = encodeParam('@p1', 'é'.repeat(10_000), utf8OnIso1);
    expect(fits.format).toMatchObject({ dataType: DataType.LONGCHAR });
    expect(decodeBack(fits, 'le')).toBe('é'.repeat(10_000));
    // 10 000 bytes of iso_1, 20 000 of UTF-8: it doesn't (LIVE: cut to 8 192 characters).
    const long = encodeParam('@p1', 'é'.repeat(10_000), iso1OnUtf8);
    expect(long.format).toMatchObject({ dataType: DataType.BLOB, blobType: 3 });
    expect(blobBytes(long)).toEqual(Buffer.from('é'.repeat(10_000), 'utf8'));
  });

  it('sends BLOB 3 data in the server charset, which the server doesn’t convert', () => {
    const inferred = encodeParam('@p1', 'é'.repeat(20_000), utf8OnIso1);
    expect(inferred.format).toMatchObject({ dataType: DataType.BLOB, blobType: 3 });
    expect(blobBytes(inferred)).toEqual(latin1('é'.repeat(20_000)));
    const text = encodeParam('@p1', { type: sql.Text, value: 'café' }, utf8OnIso1);
    expect(text.format).toMatchObject({ blobType: 3 });
    expect(blobBytes(text)).toEqual(latin1('café'));
    const typed = encodeParam('@p1', { type: sql.VarChar, value: 'é'.repeat(20_000) }, utf8OnIso1);
    expect(blobBytes(typed)).toEqual(latin1('é'.repeat(20_000)));
  });

  it('sends text the driver can’t put in the server charset as UTF-16, which the server converts', () => {
    const lacks = encodeParam('@p1', { type: sql.Text, value: 'a中' }, utf8OnIso1);
    expect(lacks.format).toMatchObject({ blobType: 5 });
    expect(decodeBack(lacks, 'le')).toBe('a中');
    const unknown = encodeParam('@p1', { type: sql.Text, value: 'é' }, unknownServer);
    expect(unknown.format).toMatchObject({ blobType: 5 });
    const ascii = encodeParam('@p1', { type: sql.Text, value: 'abc' }, unknownServer);
    expect(blobBytes(ascii)).toEqual(Buffer.from('abc'));
    // A long varchar the server can't hold, or can't be measured for, too.
    const typed = (value: string, ctx: ParamContext) =>
      encodeParam('@p1', { type: sql.VarChar, value }, ctx).format;
    expect(typed('中'.repeat(100), utf8OnIso1)).toMatchObject({ dataType: DataType.LONGCHAR });
    expect(typed('中'.repeat(10_000), utf8OnIso1)).toMatchObject({ blobType: 5 });
    expect(typed('é'.repeat(4096), unknownServer)).toMatchObject({ dataType: DataType.LONGCHAR });
    expect(typed('é'.repeat(4097), unknownServer)).toMatchObject({ blobType: 5 });
  });

  it('keeps a U+0000 from the conversion that would cut the string there', () => {
    expect(encodeParam('@p1', 'a\0b', utf8OnIso1).format).toMatchObject({ userType: 35 });
    expect(decodeBack(encodeParam('@p1', 'a\0b', utf8OnIso1), 'le')).toBe('a\0b');
    expect(encodeParam('@p1', 'a\0b', sameCharset).format.dataType).toBe(DataType.VARCHAR);
    expect(() => encodeParam('@p1', { type: sql.VarChar, value: 'a\0b' }, utf8OnIso1)).toThrow(
      expect.objectContaining({ code: 'EPARAM', message: expect.stringContaining('U+0000') }),
    );
    expect(
      encodeParam('@p1', { type: sql.VarChar, value: 'a\0b' }, sameCharset).format.dataType,
    ).toBe(DataType.VARCHAR);
    expect(blobBytes(encodeParam('@p1', { type: sql.Text, value: 'a\0b' }, utf8OnIso1))).toEqual(
      Buffer.from('a\0b'),
    );
  });
});

describe('types given as objects', () => {
  /** A column's metadata, as a result set gives it. */
  const column = (format: Partial<ColumnFormat> & { dataType: number; userType: number }) =>
    columnMetadata({ label: 'c', status: 0x20, locale: '', ...format }, 0);

  it('take a column’s metadata, its length, precision and scale where they apply', () => {
    const cases: [ColumnMetadata, unknown, Partial<ParamFormat>][] = [
      [
        column({ dataType: DataType.INTN, length: 4, userType: 7 }),
        5,
        { dataType: DataType.INTN, length: 4 },
      ],
      [
        column({ dataType: DataType.NUMN, length: 6, precision: 10, scale: 2, userType: 10 }),
        '1.235',
        { dataType: DataType.NUMN, length: 6, precision: 10, scale: 2 },
      ],
      [
        column({ dataType: DataType.DATETIMN, length: 8, userType: 12 }),
        '2026-01-01',
        { dataType: DataType.DATETIMN },
      ],
      [
        column({ dataType: DataType.BIGDATETIMEN, length: 8, scale: 6, userType: 48 }),
        '2026-01-01',
        { dataType: DataType.BIGDATETIMEN, scale: 6 },
      ],
      [
        column({ dataType: DataType.TEXT, length: 32768, tableName: 't', userType: 19 }),
        'x',
        { dataType: DataType.BLOB, blobType: 3 },
      ],
      [
        column({ dataType: DataType.LONGCHAR, length: 20, userType: 2 }),
        'x',
        { dataType: DataType.VARCHAR, length: 20 },
      ],
      [
        column({ dataType: DataType.LONGBINARY, length: 20, userType: 35 }),
        'x',
        { dataType: DataType.LONGBINARY, userType: 35 },
      ],
      [column({ dataType: DataType.BIT, userType: 16 }), true, { dataType: DataType.BIT }],
    ];
    for (const [type, value, format] of cases) {
      expect(encode({ type, value }).format, type.type).toMatchObject(format);
    }
    expect(decodeBack(encode({ type: cases[1]?.[0], value: '1.235' }), 'le')).toBe('1.24');
  });

  it('still check the parameter’s own fields, and its keys', () => {
    expect(() => encode({ type: 'int', length: 4, value: 1 })).toThrow('int takes no length');
    expect(() => encode({ type: 'varchar', lenght: 4, value: 'a' })).toThrow(
      'a typed parameter has no lenght',
    );
  });

  it('take type names in any case', () => {
    expect(encode({ type: 'INT', value: 1 }).format.dataType).toBe(DataType.INTN);
    expect(encode({ type: { type: 'Unsigned Int' }, value: 1 }).format.dataType).toBe(
      DataType.UINTN,
    );
  });
});

describe('round trips (property)', () => {
  const back = (value: unknown, order: ByteOrder): Value => decodeBack(encode(value, order), order);
  const orders = fc.constantFrom<ByteOrder>('le', 'be');

  it('integers of every width', () => {
    const widths = [
      [sql.TinyInt, 0n, 255n],
      [sql.SmallInt, -(2n ** 15n), 2n ** 15n - 1n],
      [sql.Int, -(2n ** 31n), 2n ** 31n - 1n],
      [sql.BigInt, -(2n ** 63n), 2n ** 63n - 1n],
      [sql.UnsignedSmallInt, 0n, 2n ** 16n - 1n],
      [sql.UnsignedInt, 0n, 2n ** 32n - 1n],
      [sql.UnsignedBigInt, 0n, 2n ** 64n - 1n],
    ] as const;
    for (const [type, min, max] of widths) {
      fc.assert(
        fc.property(fc.bigInt({ min, max }), orders, (n, order) => {
          const value = back({ type, value: n }, order);
          expect(BigInt(value as number | bigint)).toBe(n);
        }),
      );
    }
  });

  it('numbers inferred', () => {
    fc.assert(
      fc.property(fc.double({ noNaN: true, noDefaultInfinity: true }), orders, (n, order) => {
        const value = back(n, order);
        expect(typeof value === 'bigint' ? Number(value) : value).toBe(n === 0 ? 0 : n);
      }),
    );
  });

  it('numerics at any precision and scale', () => {
    const decimal = fc
      .integer({ min: 1, max: 38 })
      .chain((precision) =>
        fc.tuple(
          fc.constant(precision),
          fc.integer({ min: 0, max: precision }),
          fc.bigInt({ min: 0n, max: 10n ** BigInt(precision) - 1n }),
          fc.boolean(),
        ),
      );
    fc.assert(
      fc.property(decimal, orders, ([precision, scale, magnitude, negative], order) => {
        const digits = magnitude.toString().padStart(scale + 1, '0');
        const unsigned =
          scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
        const text = negative && magnitude !== 0n ? `-${unsigned}` : unsigned;
        expect(back({ type: sql.Numeric(precision, scale), value: text }, order)).toBe(text);
        expect(back({ type: sql.Decimal, value: text }, order)).toBe(text);
      }),
    );
  });

  it('money and smallmoney', () => {
    const money = (units: bigint) => {
      const digits = (units < 0n ? -units : units).toString().padStart(5, '0');
      return `${units < 0n ? '-' : ''}${digits.slice(0, -4)}.${digits.slice(-4)}`;
    };
    fc.assert(
      fc.property(fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }), orders, (units, order) => {
        expect(back({ type: sql.Money, value: money(units) }, order)).toBe(money(units));
      }),
    );
    fc.assert(
      fc.property(fc.bigInt({ min: -(2n ** 31n), max: 2n ** 31n - 1n }), orders, (units, order) => {
        expect(back({ type: sql.SmallMoney, value: money(units) }, order)).toBe(money(units));
      }),
    );
  });

  it('datetimes, dates and times the decoders print', () => {
    const DAY = 86_400_000;
    // Every day of the types' ranges, read from a Date's UTC fields.
    const day = (min: string, max: string) =>
      fc.integer({
        min: Date.parse(`${min}T00:00:00Z`) / DAY,
        max: Date.parse(`${max}T00:00:00Z`) / DAY,
      });
    const isoDate = (days: number) =>
      new Date(days * DAY).toISOString().slice(0, 10).padStart(10, '0');
    fc.assert(
      fc.property(
        day('1753-01-01', '9999-12-31'),
        fc.integer({ min: 0, max: 25_919_999 }),
        orders,
        (days, ticks, order) => {
          const ms = Math.floor(ticks / 300) * 1000 + Math.floor(((ticks % 300) * 10) / 3);
          const time = new Date(ms).toISOString().slice(11, 23);
          const text = `${isoDate(days)} ${time}`;
          expect(back({ type: sql.DateTime, value: text }, order)).toBe(text);
          expect(back({ type: sql.Time, value: time }, order)).toBe(time);
        },
      ),
    );
    fc.assert(
      fc.property(
        day('0001-01-01', '9999-12-31'),
        fc.integer({ min: 0, max: 86_399_999_999 }),
        orders,
        (days, us, order) => {
          const date = isoDate(days);
          const seconds = new Date(Math.floor(us / 1000)).toISOString().slice(11, 19);
          const time = `${seconds}.${String(us % 1_000_000).padStart(6, '0')}`;
          expect(back({ type: sql.BigDateTime, value: `${date} ${time}` }, order)).toBe(
            `${date} ${time}`,
          );
          expect(back({ type: sql.BigTime, value: time }, order)).toBe(time);
          expect(back({ type: sql.Date, value: date }, order)).toBe(date);
        },
      ),
    );
    fc.assert(
      fc.property(
        day('1900-01-01', '2079-06-06'),
        fc.integer({ min: 0, max: 1439 }),
        orders,
        (days, minutes, order) => {
          const time = new Date(minutes * 60_000).toISOString().slice(11, 19);
          const text = `${isoDate(days)} ${time}`;
          expect(back({ type: sql.SmallDateTime, value: text }, order)).toBe(text);
        },
      ),
    );
  });

  it('Dates, by their UTC fields', () => {
    const dates = fc.date({
      min: new Date('0001-01-01T00:00:00Z'),
      max: new Date('9999-12-31T23:59:59.999Z'),
      noInvalidDate: true,
    });
    fc.assert(
      fc.property(dates, orders, (date, order) => {
        const text = back(date, order) as string;
        expect(text).toBe(`${date.toISOString().replace('T', ' ').slice(0, 23)}000`);
      }),
    );
  });

  it('text, inferred and as univarchar', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme', maxLength: 300 }), orders, (text, order) => {
        const expected = text === '' ? ' ' : text;
        expect(back(text, order)).toBe(expected);
        expect(back({ type: sql.UniVarChar, value: text }, order)).toBe(expected);
        expect(back({ type: sql.UniText, value: text }, order)).toBe(expected);
      }),
    );
  });

  it('bytes', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 600 }), orders, (data, order) => {
        const expected = data.length === 0 ? Buffer.from([0]) : Buffer.from(data);
        expect(back(data, order)).toEqual(expected);
        expect(back({ type: sql.Image, value: data }, order)).toEqual(expected);
      }),
    );
  });
});

describe('in another time zone', () => {
  let saved: string | undefined;
  beforeAll(() => {
    saved = process.env.TZ;
    process.env.TZ = 'America/New_York';
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  });

  it('local reads a Date by its local fields, utc by its UTC ones', () => {
    const date = new Date('2026-07-01T02:30:00Z'); // 2026-06-30 22:30 in New York
    expect(decodeBack(encode(date, 'le', { timeZone: 'local' }), 'le')).toBe(
      '2026-06-30 22:30:00.000000',
    );
    expect(decodeBack(encode(date, 'le', { timeZone: 'utc' }), 'le')).toBe(
      '2026-07-01 02:30:00.000000',
    );
    const asDate = { type: sql.Date, value: date };
    expect(decodeBack(encode(asDate, 'le', { timeZone: 'local' }), 'le')).toBe('2026-06-30');
  });

  it('local keeps years before 100', () => {
    const date = new Date(2000, 0, 1, 12);
    date.setFullYear(5);
    expect(decodeBack(encode(date, 'le', { timeZone: 'local' }), 'le')).toBe(
      '0005-01-01 12:00:00.000000',
    );
  });
});

describe('the capabilities a type needs (02 §6)', () => {
  const ALL_BUT = (...missing: number[]): Set<number> => {
    const granted = new Set(Array.from({ length: 112 }, (_, bit) => bit));
    for (const bit of missing) granted.delete(bit);
    return granted;
  };
  /** A context that knows what was granted, checked as the session checks it (src/session/encode.ts). */
  const withGranted = (granted: ReadonlySet<number>): Partial<ParamContext> => ({
    capabilities: {
      granted,
      checkFormat: (info, userType) => checkGranted(info, userType, granted),
    },
  });

  it.each([
    [2 ** 40, 51, 'DATA_INT8'],
    [2n ** 63n, 64, 'DATA_UINTN'],
    [{ type: sql.BigDateTime, value: new Date(0) }, 93, 'DATA_BIGDATETIME'],
    [{ type: sql.BigDateTime, value: new Date(0) }, 94, 'DATA_USECS'],
    [{ type: sql.BigTime, value: '13:14:15' }, 94, 'DATA_USECS'],
    [{ type: sql.Date, value: '2026-01-02' }, 71, 'DATA_DATE'],
    [{ type: sql.Time, value: '13:14:15' }, 72, 'DATA_TIME'],
    [{ type: sql.UniVarChar, value: 'x' }, 66, 'DATA_NLBIN'],
    [{ type: sql.UniChar, value: 'x' }, 66, 'DATA_NLBIN'],
    [{ type: sql.Text, value: 'x' }, 55, 'OBJECT_CHAR'],
    [{ type: sql.Image, value: Buffer.of(1) }, 57, 'OBJECT_BINARY'],
    [{ type: sql.UniText, value: 'x' }, 84, 'REQ_BLOB_NCHAR_16'],
  ])('%o needs request bit %i (%s)', (value, bit, name) => {
    expect(() => encode(value, 'le', withGranted(ALL_BUT(bit)))).toThrow(
      expect.objectContaining({
        code: 'EPARAM',
        message: expect.stringContaining(`didn't grant request capability ${bit} (${name})`),
      }),
    );
    expect(() => encode(value, 'le', withGranted(ALL_BUT()))).not.toThrow();
    // Unknown, every capability is assumed.
    expect(() => encode(value, 'le')).not.toThrow();
  });

  it.each([93, 94])(
    'an untyped Date goes as DATETIMN(8), rounded to 1/300 s, without request bit %i',
    (bit) => {
      const date = new Date(Date.UTC(2026, 9, 12, 13, 14, 15, 123));
      const encoded = encode(date, 'le', withGranted(ALL_BUT(bit)));
      expect(encoded.format).toMatchObject({ dataType: DataType.DATETIMN, length: 8 });
      expect(decodeBack(encoded, 'le')).toBe('2026-10-12 13:14:15.123');
      expect(encode(date, 'le', withGranted(ALL_BUT())).format.dataType).toBe(
        DataType.BIGDATETIMEN,
      );
      expect(encode(date, 'le').format.dataType).toBe(DataType.BIGDATETIMEN);
      expect(() => encode(new Date('1700-01-01'), 'le', withGranted(ALL_BUT(bit)))).toThrow(
        /1753-01-01.*didn't grant request capabilities 93 and 94/,
      );
    },
  );

  it('a NULL of the type needs it too; the base types and LONGCHAR/LONGBINARY need nothing', () => {
    expect(() => encode({ type: sql.BigInt, value: null }, 'le', withGranted(new Set()))).toThrow(
      /capability 51/,
    );
    for (const value of [1, 1.5, 'x', 'x'.repeat(1000), Buffer.alloc(1000), true, null]) {
      expect(() => encode(value, 'le', withGranted(new Set()))).not.toThrow();
    }
    expect(() =>
      encode({ type: sql.Decimal(10, 2), value: '1.5' }, 'le', withGranted(new Set())),
    ).not.toThrow();
  });
});

describe('snapshotParam', () => {
  it('copies what the caller could change, and keeps the rest', () => {
    const bytes = Buffer.of(1, 2);
    const date = new Date(0);
    const column = { type: 'varbinary', length: 10 };
    const typed = { type: column, value: Buffer.of(3), length: 20 };
    const before = encode(typed);
    const copies = [bytes, date, typed].map(snapshotParam);
    bytes[0] = 9;
    date.setTime(1);
    typed.value[0] = 9;
    column.length = 99;
    typed.length = 99;
    expect(copies).toEqual([
      Uint8Array.of(1, 2),
      new Date(0),
      { type: { type: 'varbinary', length: 10 }, value: Uint8Array.of(3), length: 20 },
    ]);
    // Still a typed parameter, encoded as the original was at the time.
    expect(encode(copies[2])).toEqual(before);
    for (const value of [1, 1n, 'x', true, null, undefined, Symbol.for('x'), [1]]) {
      expect(snapshotParam(value)).toBe(value);
    }
    const factory = { type: sql.VarChar, value: 'x' };
    expect(snapshotParam(factory)).toEqual(factory);
    expect(encode(snapshotParam(factory))).toEqual(encode(factory));
  });
});
