// The value decoders (docs/protocol/02-datatypes.md §3.2-3.15) on the
// golden byte vectors of 02 Appendix A, plus synthetic ones for what the
// appendix lacks, in both byte orders and at every chunk boundary, and
// property tests for datetime ticks, bigdatetime microseconds and numeric
// extremes. result-captures.test.ts checks the same decoders on real data.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AseError } from '../../../src/errors.ts';
import { type ByteOrder, ByteReader } from '../../../src/protocol/bytes/byte-reader.ts';
import { ByteWriter } from '../../../src/protocol/bytes/byte-writer.ts';
import { createParseContext } from '../../../src/protocol/tokens/token-stream-parser.ts';
import { DataType } from '../../../src/types/datatypes.ts';
import { ticksToMs } from '../../../src/types/datetime.ts';
import { readValue, type Value, type ValueFormat } from '../../../src/types/values.ts';
import { parseAllSplits } from '../../helpers/chunked.ts';

const ORDERS: readonly ByteOrder[] = ['le', 'be'];

type Format = Omit<ValueFormat, 'status' | 'userType'> & { userType?: number };

/** Reads one value written by `write`, with the input fed in every chunking. */
function decode(order: ByteOrder, format: Format, write: (w: ByteWriter) => void): Value {
  const w = new ByteWriter(order);
  write(w);
  return decodeBytes(order, format, w.toBuffer());
}

function decodeBytes(order: ByteOrder, format: Format, bytes: Buffer): Value {
  return parseAllSplits(bytes, (chunks) => {
    const reader = new ByteReader(order);
    for (const chunk of chunks) reader.push(chunk);
    const value = readValue(
      reader,
      { status: 0, userType: 0, ...format },
      createParseContext(order),
    );
    expect(reader.available()).toBe(0);
    return value;
  });
}

interface Vector {
  name: string;
  format: Format;
  /** The value as the server sends it, length prefix included, in either byte order. */
  write: (w: ByteWriter) => void;
  /** The same bytes from a little-endian session, as 02 Appendix A gives them. */
  le: string;
  value: Value;
}

const t = (dataType: number, length?: number): Format =>
  length === undefined ? { dataType } : { dataType, length };
const unichar = (length: number, userType = 35): Format => ({
  dataType: DataType.LONGBINARY,
  length,
  userType,
});
const textPtr = (dataType: number): Format => ({ dataType, length: 32768, tableName: '' });
const blob = (blobType: number): Format => ({ dataType: DataType.BLOB, blobType, classId: '' });

/** UTF-16 code units, each in the writer's byte order. */
const utf16 = (w: ByteWriter, text: string): ByteWriter => {
  for (let i = 0; i < text.length; i++) w.u16(text.charCodeAt(i));
  return w;
};

/** The text pointer and timestamp of `text 'hello'` (02 Appendix A), opaque bytes in either order. */
const POINTER = Buffer.from('a2030000000000000000000095510000', 'hex');
const TIMESTAMP = Buffer.from('0000000000005195', 'hex');

/** A 24-byte LOB locator (02 Appendix A), opaque. */
const LOCATOR = Buffer.from('288c568a0100000001000000040100800100000000000000', 'hex');

const numeric = (dataType: number, length: number, precision: number, scale: number): Format => ({
  dataType,
  length,
  precision,
  scale,
});

// 02 Appendix A, ROW payloads from a live LE session.
const VECTORS: Vector[] = [
  // Integers: a 1-byte one is unsigned, an 8-byte one a bigint (02 §3.2).
  { name: 'tinyint 255', format: t(DataType.INT1), write: (w) => w.u8(255), le: 'ff', value: 255 },
  {
    name: 'INTN(1) 255',
    format: t(DataType.INTN, 1),
    write: (w) => w.u8(1).u8(255),
    le: '01ff',
    value: 255,
  },
  { name: 'smallint -2', format: t(DataType.INT2), write: (w) => w.i16(-2), le: 'feff', value: -2 },
  {
    name: 'INTN(2) -2',
    format: t(DataType.INTN, 2),
    write: (w) => w.u8(2).i16(-2),
    le: '02feff',
    value: -2,
  },
  {
    name: 'int 16909060',
    format: t(DataType.INT4),
    write: (w) => w.i32(16909060),
    le: '04030201',
    value: 16909060,
  },
  {
    name: 'INTN(4) 16909060',
    format: t(DataType.INTN, 4),
    write: (w) => w.u8(4).i32(16909060),
    le: '0404030201',
    value: 16909060,
  },
  {
    name: 'bigint 0x0102030405060708',
    format: t(DataType.INT8),
    write: (w) => w.i64(0x0102030405060708n),
    le: '0807060504030201',
    value: 0x0102030405060708n,
  },
  {
    name: 'INTN(8) 0x0102030405060708',
    format: t(DataType.INTN, 8),
    write: (w) => w.u8(8).i64(0x0102030405060708n),
    le: '080807060504030201',
    value: 0x0102030405060708n,
  },
  {
    name: 'INTN(8) min',
    format: t(DataType.INTN, 8),
    write: (w) => w.u8(8).i64(-(2n ** 63n)),
    le: '080000000000000080',
    value: -(2n ** 63n),
  },
  { name: 'INTN NULL', format: t(DataType.INTN, 4), write: (w) => w.u8(0), le: '00', value: null },
  // Unsigned integers (02 §3.2), and SINT1, which ASE never sends.
  {
    name: 'usmallint 65535',
    format: t(DataType.UINT2),
    write: (w) => w.u16(65535),
    le: 'ffff',
    value: 65535,
  },
  {
    name: 'UINTN(2) 65535',
    format: t(DataType.UINTN, 2),
    write: (w) => w.u8(2).u16(65535),
    le: '02ffff',
    value: 65535,
  },
  {
    name: 'uint 4294967295',
    format: t(DataType.UINT4),
    write: (w) => w.u32(4294967295),
    le: 'ffffffff',
    value: 4294967295,
  },
  {
    name: 'UINTN(4) 16909060',
    format: t(DataType.UINTN, 4),
    write: (w) => w.u8(4).u32(16909060),
    le: '0404030201',
    value: 16909060,
  },
  {
    name: 'ubigint 2^64-1',
    format: t(DataType.UINT8),
    write: (w) => w.u64(2n ** 64n - 1n),
    le: 'ffffffffffffffff',
    value: 2n ** 64n - 1n,
  },
  {
    name: 'UINTN(8) 2^64-1',
    format: t(DataType.UINTN, 8),
    write: (w) => w.u8(8).u64(2n ** 64n - 1n),
    le: '08ffffffffffffffff',
    value: 2n ** 64n - 1n,
  },
  {
    name: 'UINTN(1) 255',
    format: t(DataType.UINTN, 1),
    write: (w) => w.u8(1).u8(255),
    le: '01ff',
    value: 255,
  },
  // Asymmetric bytes and the high bit set, so a byte-order slip shows.
  {
    name: 'usmallint 0x0102',
    format: t(DataType.UINT2),
    write: (w) => w.u16(0x0102),
    le: '0201',
    value: 0x0102,
  },
  {
    name: 'UINTN(2) 0x8001',
    format: t(DataType.UINTN, 2),
    write: (w) => w.u8(2).u16(0x8001),
    le: '020180',
    value: 0x8001,
  },
  {
    name: 'uint 0x80010203',
    format: t(DataType.UINT4),
    write: (w) => w.u32(0x8001_0203),
    le: '03020180',
    value: 0x8001_0203,
  },
  {
    name: 'ubigint 0x0102030405060708',
    format: t(DataType.UINT8),
    write: (w) => w.u64(0x0102_0304_0506_0708n),
    le: '0807060504030201',
    value: 0x0102_0304_0506_0708n,
  },
  {
    name: 'UINTN(8) 0x8001020304050607',
    format: t(DataType.UINTN, 8),
    write: (w) => w.u8(8).u64(0x8001_0203_0405_0607n),
    le: '080706050403020180',
    value: 0x8001_0203_0405_0607n,
  },
  {
    name: 'UINTN NULL',
    format: t(DataType.UINTN, 8),
    write: (w) => w.u8(0),
    le: '00',
    value: null,
  },
  { name: 'SINT1 -1', format: t(DataType.SINT1), write: (w) => w.i8(-1), le: 'ff', value: -1 },
  // Floats (02 §3.3).
  {
    name: 'real 1.5',
    format: t(DataType.FLT4),
    write: (w) => w.f32(1.5),
    le: '0000c03f',
    value: 1.5,
  },
  {
    name: 'FLTN(4) 1.5',
    format: t(DataType.FLTN, 4),
    write: (w) => w.u8(4).f32(1.5),
    le: '040000c03f',
    value: 1.5,
  },
  {
    name: 'float -2.25',
    format: t(DataType.FLT8),
    write: (w) => w.f64(-2.25),
    le: '00000000000002c0',
    value: -2.25,
  },
  {
    name: 'FLTN(8) -2.25',
    format: t(DataType.FLTN, 8),
    write: (w) => w.u8(8).f64(-2.25),
    le: '0800000000000002c0',
    value: -2.25,
  },
  { name: 'FLTN NULL', format: t(DataType.FLTN, 8), write: (w) => w.u8(0), le: '00', value: null },
  // BIT: any nonzero byte is true (02 §3.4).
  { name: 'bit 1', format: t(DataType.BIT), write: (w) => w.u8(1), le: '01', value: true },
  { name: 'bit 0', format: t(DataType.BIT), write: (w) => w.u8(0), le: '00', value: false },
  { name: 'bit 2', format: t(DataType.BIT), write: (w) => w.u8(2), le: '02', value: true },
  // Money: high half first, each half in session order (02 §3.5).
  {
    name: 'money 123456.7891',
    format: t(DataType.MONEY),
    write: (w) => w.i32(0).u32(1234567891),
    le: '00000000d3029649',
    value: '123456.7891',
  },
  {
    name: 'money min',
    format: t(DataType.MONEY),
    write: (w) => w.i32(-0x8000_0000).u32(0),
    le: '0000008000000000',
    value: '-922337203685477.5808',
  },
  {
    name: 'money max',
    format: t(DataType.MONEY),
    write: (w) => w.i32(0x7fff_ffff).u32(0xffff_ffff),
    le: 'ffffff7fffffffff',
    value: '922337203685477.5807',
  },
  {
    name: 'smallmoney -1.0001',
    format: t(DataType.SHORTMONEY),
    write: (w) => w.i32(-10001),
    le: 'efd8ffff',
    value: '-1.0001',
  },
  {
    name: 'MONEYN(8) -5.0001',
    format: t(DataType.MONEYN, 8),
    write: (w) => w.u8(8).i32(-1).u32(0xffff_3caf),
    le: '08ffffffffaf3cffff',
    value: '-5.0001',
  },
  {
    name: 'MONEYN(4) 0.01',
    format: t(DataType.MONEYN, 4),
    write: (w) => w.u8(4).i32(100),
    le: '0464000000',
    value: '0.0100',
  },
  {
    name: 'MONEYN NULL',
    format: t(DataType.MONEYN, 8),
    write: (w) => w.u8(0),
    le: '00',
    value: null,
  },
  // Datetime: days since 1900, then 1/300 s ticks (02 §3.6).
  {
    name: 'datetime 2026-10-12 13:14:15.996',
    format: t(DataType.DATETIME),
    write: (w) => w.i32(46305).u32(14296799),
    le: 'e1b40000df26da00',
    value: new Date('2026-10-12T13:14:15.996Z'),
  },
  {
    name: 'datetime 1753-01-01',
    format: t(DataType.DATETIME),
    write: (w) => w.i32(-53690).u32(0),
    le: '462effff00000000',
    value: new Date('1753-01-01T00:00:00.000Z'),
  },
  {
    name: 'DATETIMN(8) 1899-12-31 23:59:59.996',
    format: t(DataType.DATETIMN, 8),
    write: (w) => w.u8(8).i32(-1).u32(25919999),
    le: '08ffffffffff818b01',
    value: new Date('1899-12-31T23:59:59.996Z'),
  },
  {
    name: 'smalldatetime 2026-10-12 13:14',
    format: t(DataType.SHORTDATE),
    write: (w) => w.u16(46305).u16(794),
    le: 'e1b41a03',
    value: new Date('2026-10-12T13:14:00.000Z'),
  },
  {
    name: 'DATETIMN(4) 2079-06-06 23:59',
    format: t(DataType.DATETIMN, 4),
    write: (w) => w.u8(4).u16(65535).u16(1439),
    le: '04ffff9f05',
    value: new Date('2079-06-06T23:59:00.000Z'),
  },
  {
    name: 'DATETIMN NULL',
    format: t(DataType.DATETIMN, 8),
    write: (w) => w.u8(0),
    le: '00',
    value: null,
  },
  // Date and time: days since 1900, ticks since midnight on 1900-01-01 (02 §3.6).
  {
    name: 'date 2026-10-12',
    format: t(DataType.DATE),
    write: (w) => w.i32(46305),
    le: 'e1b40000',
    value: new Date('2026-10-12T00:00:00.000Z'),
  },
  {
    name: 'date 0001-01-01',
    format: t(DataType.DATE),
    write: (w) => w.i32(-693595),
    le: 'a56af5ff',
    value: new Date('0001-01-01T00:00:00.000Z'),
  },
  {
    name: 'DATEN(4) 9999-12-31',
    format: t(DataType.DATEN, 4),
    write: (w) => w.u8(4).i32(2958463),
    le: '047f242d00',
    value: new Date('9999-12-31T00:00:00.000Z'),
  },
  {
    name: 'DATEN NULL',
    format: t(DataType.DATEN, 4),
    write: (w) => w.u8(0),
    le: '00',
    value: null,
  },
  {
    name: 'time 13:14:15.996',
    format: t(DataType.TIME),
    write: (w) => w.i32(14296799),
    le: 'df26da00',
    value: new Date('1900-01-01T13:14:15.996Z'),
  },
  {
    name: 'TIMEN(4) 23:59:59.996',
    format: t(DataType.TIMEN, 4),
    write: (w) => w.u8(4).i32(25919999),
    le: '04ff818b01',
    value: new Date('1900-01-01T23:59:59.996Z'),
  },
  {
    name: 'TIMEN NULL',
    format: t(DataType.TIMEN, 4),
    write: (w) => w.u8(0),
    le: '00',
    value: null,
  },
  // BIGDATETIME: µs since 0000-01-01; BIGTIME: µs since midnight; both to the ms (02 §3.7).
  {
    name: 'bigdatetime 2026-10-12 13:14:15.123456',
    format: { dataType: DataType.BIGDATETIMEN, length: 8, scale: 6 },
    write: (w) => w.u8(8).u64(0x00e3_3a66_229d_3a00n),
    le: '08003a9d22663ae300',
    value: new Date('2026-10-12T13:14:15.123Z'),
  },
  {
    name: 'bigdatetime 0001-01-01 00:00:00.000001',
    format: { dataType: DataType.BIGDATETIMEN, length: 8, scale: 6 },
    write: (w) => w.u8(8).u64(31_622_400_000_001n),
    le: '080140eba9c21c0000',
    value: new Date('0001-01-01T00:00:00.000Z'),
  },
  {
    name: 'bigdatetime 9999-12-31 23:59:59.999999',
    format: { dataType: DataType.BIGDATETIMEN, length: 8, scale: 6 },
    write: (w) => w.u8(8).u64(0x0461_20ce_758a_5fffn),
    le: '08ff5f8a75ce206104',
    value: new Date('9999-12-31T23:59:59.999Z'),
  },
  {
    name: 'BIGDATETIMEN NULL',
    format: { dataType: DataType.BIGDATETIMEN, length: 8, scale: 6 },
    write: (w) => w.u8(0),
    le: '00',
    value: null,
  },
  {
    name: 'bigtime 13:14:15.123456',
    format: { dataType: DataType.BIGTIMEN, length: 8, scale: 6 },
    write: (w) => w.u8(8).u64(0x0000_000b_1877_7a00n),
    le: '08007a77180b000000',
    value: new Date('1900-01-01T13:14:15.123Z'),
  },
  {
    name: 'BIGTIMEN NULL',
    format: { dataType: DataType.BIGTIMEN, length: 8, scale: 6 },
    write: (w) => w.u8(0),
    le: '00',
    value: null,
  },
  // Numeric: sign, then a big-endian magnitude in either session order (02 §3.8).
  {
    name: 'numeric(10,2) 12345678.90',
    format: numeric(DataType.NUMN, 6, 10, 2),
    write: (w) => w.u8(6).u8(0).bytes(Buffer.from('00499602d2', 'hex')),
    le: '060000499602d2',
    value: '12345678.90',
  },
  {
    name: 'numeric(10,2) -0.01',
    format: numeric(DataType.NUMN, 6, 10, 2),
    write: (w) => w.u8(6).u8(1).bytes(Buffer.from('0000000001', 'hex')),
    le: '06010000000001',
    value: '-0.01',
  },
  {
    name: 'numeric(1,0) 9',
    format: numeric(DataType.NUMN, 2, 1, 0),
    write: (w) => w.u8(2).u8(0).u8(9),
    le: '020009',
    value: '9',
  },
  {
    name: 'decimal(38,0) 10^38-1',
    format: numeric(DataType.DECN, 17, 38, 0),
    write: (w) => w.u8(17).u8(0).bytes(Buffer.from('4b3b4ca85a86c47a098a223fffffffff', 'hex')),
    le: '11004b3b4ca85a86c47a098a223fffffffff',
    value: '9'.repeat(38),
  },
  {
    name: 'numeric(38,38) 1e-38',
    format: numeric(DataType.NUMN, 17, 38, 38),
    write: (w) => w.u8(17).u8(0).zeros(15).u8(1),
    le: `1100${'00'.repeat(15)}01`,
    value: `0.${'0'.repeat(37)}1`,
  },
  {
    name: 'numeric(5,5) 0.12345',
    format: numeric(DataType.NUMN, 4, 5, 5),
    write: (w) => w.u8(4).u8(0).bytes(Buffer.from('003039', 'hex')),
    le: '0400003039',
    value: '0.12345',
  },
  {
    name: 'numeric(10,2) shorter than its format (a parameter echo)',
    format: numeric(DataType.NUMN, 6, 10, 2),
    write: (w) => w.u8(2).u8(1).u8(1),
    le: '020101',
    value: '-0.01',
  },
  {
    name: 'NUMN NULL',
    format: numeric(DataType.NUMN, 6, 10, 2),
    write: (w) => w.u8(0),
    le: '00',
    value: null,
  },
  // Character data, in the session charset (utf8 here), never padded or trimmed (02 §3.9).
  {
    name: "char(5) NOT NULL 'ab'",
    format: t(DataType.CHAR, 5),
    write: (w) => w.u8(5).bytes(Buffer.from('ab   ')),
    le: '056162202020',
    value: 'ab   ',
  },
  {
    name: "varchar 'ab'",
    format: t(DataType.VARCHAR, 5),
    write: (w) => w.u8(2).bytes(Buffer.from('ab')),
    le: '026162',
    value: 'ab',
  },
  {
    name: "varchar '' (a single space)",
    format: t(DataType.VARCHAR, 5),
    write: (w) => w.u8(1).u8(0x20),
    le: '0120',
    value: ' ',
  },
  {
    name: 'VARCHAR NULL',
    format: t(DataType.VARCHAR, 5),
    write: (w) => w.u8(0),
    le: '00',
    value: null,
  },
  {
    name: "LONGCHAR 'x' × 260",
    format: t(DataType.LONGCHAR, 300),
    write: (w) => w.u32(260).bytes(Buffer.alloc(260, 'x')),
    le: `04010000${'78'.repeat(260)}`,
    value: 'x'.repeat(260),
  },
  {
    name: "LONGCHAR 'café' (utf8 session)",
    format: t(DataType.LONGCHAR, 20),
    write: (w) => w.u32(5).bytes(Buffer.from('café')),
    le: '05000000636166c3a9',
    value: 'café',
  },
  {
    name: 'LONGCHAR NULL',
    format: t(DataType.LONGCHAR, 20),
    write: (w) => w.u32(0),
    le: '00000000',
    value: null,
  },
  // Binary data: a Buffer, padding and all (02 §3.10).
  {
    name: 'binary(4) NOT NULL 0x01',
    format: t(DataType.BINARY, 4),
    write: (w) => w.u8(4).bytes(Buffer.from('01000000', 'hex')),
    le: '0401000000',
    value: Buffer.from('01000000', 'hex'),
  },
  {
    name: 'varbinary 0x01',
    format: t(DataType.VARBINARY, 4),
    write: (w) => w.u8(1).u8(1),
    le: '0101',
    value: Buffer.from('01', 'hex'),
  },
  {
    name: 'timestamp (VARBINARY usertype 80)',
    format: { ...t(DataType.VARBINARY, 8), userType: 80 },
    write: (w) => w.u8(8).bytes(Buffer.from('0000000000005194', 'hex')),
    le: '080000000000005194',
    value: Buffer.from('0000000000005194', 'hex'),
  },
  {
    name: 'LONGBINARY 0xdeadbeef',
    format: t(DataType.LONGBINARY, 8),
    write: (w) => w.u32(4).bytes(Buffer.from('deadbeef', 'hex')),
    le: '04000000deadbeef',
    value: Buffer.from('deadbeef', 'hex'),
  },
  {
    name: 'VARBINARY NULL',
    format: t(DataType.VARBINARY, 4),
    write: (w) => w.u8(0),
    le: '00',
    value: null,
  },
  // unichar and univarchar: LONGBINARY usertype 34/35, UTF-16 in session order (02 §3.11).
  {
    name: 'univarchar 中éa',
    format: unichar(20),
    write: (w) => utf16(w.u32(6), '中éa'),
    le: '060000002d4ee9006100',
    value: '中éa',
  },
  {
    name: "unichar(4) NOT NULL 'ab', blank-padded",
    format: unichar(8, 34),
    write: (w) => utf16(w.u32(8), 'ab  '),
    le: '080000006100620020002000',
    value: 'ab  ',
  },
  {
    name: 'emoji U+1F600: 4 bytes under a format length of 2',
    format: unichar(2),
    write: (w) => utf16(w.u32(4), '\u{1f600}'),
    le: '040000003dd800de',
    value: '\u{1f600}',
  },
  {
    name: 'univarchar NULL',
    format: unichar(20),
    write: (w) => w.u32(0),
    le: '00000000',
    value: null,
  },
  // Text-pointer types: pointer, timestamp, u32 length, data (02 §3.12).
  {
    name: "text 'hello'",
    format: textPtr(DataType.TEXT),
    write: (w) => w.u8(16).bytes(POINTER).bytes(TIMESTAMP).u32(5).bytes(Buffer.from('hello')),
    le: `10${POINTER.toString('hex')}${TIMESTAMP.toString('hex')}0500000068656c6c6f`,
    value: 'hello',
  },
  {
    name: 'text NULL',
    format: textPtr(DataType.TEXT),
    write: (w) => w.u8(0),
    le: '00',
    value: null,
  },
  {
    name: "convert(text, 'lit'): a dummy pointer of all ff",
    format: textPtr(DataType.TEXT),
    write: (w) => w.u8(16).bytes(Buffer.alloc(24, 0xff)).u32(3).bytes(Buffer.from('lit')),
    le: `10${'ff'.repeat(24)}030000006c6974`,
    value: 'lit',
  },
  {
    name: 'image 0x0102',
    format: textPtr(DataType.IMAGE),
    write: (w) => w.u8(16).bytes(POINTER).bytes(TIMESTAMP).u32(2).u8(1).u8(2),
    le: `10${POINTER.toString('hex')}${TIMESTAMP.toString('hex')}020000000102`,
    value: Buffer.from([1, 2]),
  },
  {
    name: 'unitext a中',
    format: textPtr(DataType.UNITEXT),
    write: (w) => utf16(w.u8(16).bytes(POINTER).bytes(TIMESTAMP).u32(4), 'a中'),
    le: `10${POINTER.toString('hex')}${TIMESTAMP.toString('hex')}0400000061002d4e`,
    value: 'a中',
  },
  {
    name: 'xml, read like text',
    format: textPtr(DataType.XML),
    write: (w) => w.u8(16).bytes(POINTER).bytes(TIMESTAMP).u32(4).bytes(Buffer.from('<a/>')),
    le: `10${POINTER.toString('hex')}${TIMESTAMP.toString('hex')}040000003c612f3e`,
    value: '<a/>',
  },
  // Secure SQL Server labels, laid out like VARCHAR (02 §3.15).
  {
    name: "sensitivity 'x'",
    format: t(DataType.SENSITIVITY, 10),
    write: (w) => w.u8(1).bytes(Buffer.from('x')),
    le: '0178',
    value: 'x',
  },
  {
    name: "boundary 'y'",
    format: t(DataType.BOUNDARY, 10),
    write: (w) => w.u8(1).bytes(Buffer.from('y')),
    le: '0179',
    value: 'y',
  },
  // BLOB: serialization, sub-class id, [locator], chunks with the high bit on all but the last (02 §3.13).
  {
    name: "BLOB long char 'hello' in two chunks",
    format: blob(3),
    write: (w) =>
      w
        .u8(0)
        .u16(0)
        .u32(0x8000_0002)
        .bytes(Buffer.from('he'))
        .u32(0x8000_0003)
        .bytes(Buffer.from('llo'))
        .u32(0),
    le: '000000020000806865030000806c6c6f00000000',
    value: 'hello',
  },
  {
    name: 'BLOB long char with a character split across chunks',
    format: blob(3),
    write: (w) => w.u8(0).u16(0).u32(0x8000_0001).u8(0xc3).u32(0x8000_0001).u8(0xa9).u32(0),
    le: '00000001000080c301000080a900000000',
    value: 'é',
  },
  {
    name: 'BLOB long binary',
    format: blob(4),
    write: (w) => w.u8(0).u16(0).u32(0x8000_0002).u8(1).u8(2).u32(0),
    le: '00000002000080010200000000',
    value: Buffer.from([1, 2]),
  },
  {
    name: 'BLOB unichar, UTF-16 in session order',
    format: blob(5),
    write: (w) => utf16(w.u8(0).u16(0).u32(0x8000_0004), 'a中').u32(0),
    le: '0000000400008061002d4e00000000',
    value: 'a中',
  },
  {
    name: 'BLOB unichar, UTF-8',
    format: blob(5),
    write: (w) => w.u8(1).u16(0).u32(0x8000_0002).bytes(Buffer.from('é')).u32(0),
    le: '01000002000080c3a900000000',
    value: 'é',
  },
  {
    name: 'BLOB Java object: its serialized bytes',
    format: blob(1),
    write: (w) => w.u8(1).u16(1).u8(0x78).u32(0x8000_0001).u8(0xac).u32(0),
    le: '0101007801000080ac00000000',
    value: Buffer.from([0xac]),
  },
  {
    name: 'BLOB with no chunks: NULL',
    format: blob(3),
    write: (w) => w.u8(0).u16(0).u32(0),
    le: '00000000000000',
    value: null,
  },
  {
    name: 'text locator: the locator',
    format: blob(6),
    write: (w) => w.u8(0).u16(0).i64(7n).u16(LOCATOR.length).bytes(LOCATOR).u32(0),
    le: `00000007000000000000001800${LOCATOR.toString('hex')}00000000`,
    value: LOCATOR,
  },
  {
    name: 'NULL text locator: no locator bytes (LIVE)',
    format: blob(6),
    write: (w) => w.u8(0).u16(0).i64(0n).u16(0).u32(0),
    le: '00'.repeat(17),
    value: null,
  },
  // A text pointer with no data: a value cut to nothing by `set textsize`, not NULL (LIVE).
  {
    name: 'unitext cut to no data',
    format: textPtr(DataType.UNITEXT),
    write: (w) => w.u8(16).bytes(POINTER).bytes(TIMESTAMP).u32(0),
    le: `10${POINTER.toString('hex')}${TIMESTAMP.toString('hex')}00000000`,
    value: '',
  },
  {
    name: 'image cut to no data',
    format: textPtr(DataType.IMAGE),
    write: (w) => w.u8(16).bytes(POINTER).bytes(TIMESTAMP).u32(0),
    le: `10${POINTER.toString('hex')}${TIMESTAMP.toString('hex')}00000000`,
    value: Buffer.alloc(0),
  },
];

describe('golden vectors (02 Appendix A, and synthetic ones)', () => {
  it.each(VECTORS)('$name: the LE bytes are as listed', ({ write, le }) => {
    const w = new ByteWriter('le');
    write(w);
    expect(w.toBuffer().toString('hex')).toBe(le);
  });

  describe.each(ORDERS)('%s session', (order) => {
    it.each(VECTORS)('$name', ({ format, write, value }) => {
      expect(decode(order, format, write)).toEqual(value);
    });
  });
});

describe.each(ORDERS)('value decoders (%s)', (order) => {
  it('reads a BE-only numeric magnitude the same in either session order', () => {
    const bytes = Buffer.from('060000499602d2', 'hex');
    expect(decodeBytes(order, numeric(DataType.NUMN, 6, 10, 2), bytes)).toBe('12345678.90');
  });

  it('decodes text in the session charset', () => {
    const w = new ByteWriter(order).u8(4).bytes(Buffer.from('caf\xe9', 'latin1'));
    const ctx = { ...createParseContext(order), decodeText: (b: Buffer) => b.toString('latin1') };
    const reader = new ByteReader(order);
    reader.push(w.toBuffer());
    expect(readValue(reader, { status: 0, userType: 2, dataType: DataType.VARCHAR }, ctx)).toBe(
      'café',
    );
  });

  it('reads unichar in the session byte order, not always little-endian', () => {
    // 中éa as ASE sent it to an LE and a BE login (02 §3.11, LIVE).
    const data = order === 'le' ? '2d4ee9006100' : '4e2d00e90061';
    const bytes = Buffer.from(`${order === 'le' ? '06000000' : '00000006'}${data}`, 'hex');
    expect(decodeBytes(order, unichar(20), bytes)).toBe('中éa');
  });

  it('keeps a lone surrogate as it is', () => {
    expect(decode(order, unichar(2), (w) => w.u32(2).u16(0xd83d))).toBe('\ud83d');
  });

  it('keeps a LONGBINARY of any other usertype as bytes', () => {
    const value = decode(order, unichar(4, 4), (w) => w.u32(2).u8(0x61).u8(0));
    expect(value).toEqual(Buffer.from('6100', 'hex'));
  });

  it('rejects UTF-16 data of an odd length', () => {
    const bytes = new ByteWriter(order).u32(3).bytes(Buffer.from('610062', 'hex')).toBuffer();
    expect(() => decodeBytes(order, unichar(20), bytes)).toThrow(
      /UTF-16 data can't be 3 bytes long/,
    );
  });

  it.each([
    ['INTN', 3, DataType.INTN],
    ['FLTN', 2, DataType.FLTN],
    ['MONEYN', 2, DataType.MONEYN],
    ['DATETIMN', 6, DataType.DATETIMN],
    ['UINTN', 3, DataType.UINTN],
    ['DATEN', 8, DataType.DATEN],
    ['TIMEN', 8, DataType.TIMEN],
    ['BIGDATETIMEN', 4, DataType.BIGDATETIMEN],
    ['BIGTIMEN', 4, DataType.BIGTIMEN],
  ])('%s: rejects a value of length %i', (name, length, dataType) => {
    const bytes = new ByteWriter(order).u8(length).zeros(length).toBuffer();
    let thrown: unknown;
    try {
      decodeBytes(order, { dataType, length: 8 }, bytes);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AseError);
    expect(thrown).toMatchObject({
      code: 'EPROTOCOL',
      message: expect.stringMatching(new RegExp(`${name} value can't be ${length} bytes long$`)),
    });
  });

  it('rejects a numeric sign byte other than 0 or 1', () => {
    const reader = new ByteReader(order);
    reader.push(Buffer.from('020209', 'hex'));
    const format = { status: 0, userType: 10, ...numeric(DataType.NUMN, 2, 1, 0) };
    expect(() => readValue(reader, format, createParseContext(order))).toThrow(
      /can't have sign byte 2/,
    );
  });
});

describe('datetime ticks', () => {
  // ASE's own rendering of the first ticks of a second (02 §3.6, LIVE).
  it('give the milliseconds ASE reports', () => {
    expect([0, 1, 2, 3, 4, 299].map(ticksToMs)).toEqual([0, 3, 6, 10, 13, 996]);
  });

  it('all 300 ticks of a second decode to distinct milliseconds that encode back to them', () => {
    const ms = Array.from({ length: 300 }, (_, tick) => ticksToMs(tick));
    expect(new Set(ms).size).toBe(300);
    // The encoder rule of 02 §3.6: ticks = round(ms · 3/10).
    expect(ms.map((m) => Math.round((m * 3) / 10))).toEqual(ms.map((_, tick) => tick));
  });

  it.each(ORDERS)('every datetime decodes to its day and tick (%s)', (order) => {
    fc.assert(
      fc.property(
        fc.integer({ min: -53_690, max: 2_958_463 }),
        fc.integer({ min: 0, max: 25_919_999 }),
        (days, ticks) => {
          const w = new ByteWriter(order).i32(days).u32(ticks);
          const reader = new ByteReader(order);
          reader.push(w.toBuffer());
          const value = readValue(
            reader,
            { status: 0, userType: 12, dataType: DataType.DATETIME },
            createParseContext(order),
          ) as Date;
          const msOfDay = ticksToMs(ticks);
          expect(value.getTime()).toBe((days - 25_567) * 86_400_000 + msOfDay);
          expect(value.getUTCMilliseconds()).toBe(msOfDay % 1000);
        },
      ),
    );
  });
});

describe('bigdatetime and bigtime microseconds', () => {
  /** µs from 0000-01-01 (bigdatetime's epoch) to 1970-01-01 (02 §3.7). */
  const UNIX_EPOCH_US = 62_167_219_200_000_000n;
  const MIN = 31_622_400_000_000n; // 0001-01-01
  const MAX = 0x0461_20ce_758a_5fffn; // 9999-12-31 23:59:59.999999

  /** Floor division, which BigInt's `/` isn't for negative values. */
  const floorDiv = (a: bigint, b: bigint): bigint => (a < 0n ? -((-a + b - 1n) / b) : a / b);

  function decodeU64(order: ByteOrder, dataType: number, us: bigint): Date {
    const bytes = new ByteWriter(order).u8(8).u64(us).toBuffer();
    return decodeBytes(order, { dataType, length: 8, scale: 6 }, bytes) as Date;
  }

  it.each(ORDERS)('every bigdatetime is the unix time it stands for, to the ms (%s)', (order) => {
    fc.assert(
      fc.property(fc.bigInt({ min: MIN, max: MAX }), (us) => {
        const date = decodeU64(order, DataType.BIGDATETIMEN, us);
        expect(date.getTime()).toBe(Number(floorDiv(us - UNIX_EPOCH_US, 1000n)));
      }),
    );
  });

  it.each(ORDERS)('every bigtime is a time on 1900-01-01, to the ms (%s)', (order) => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 86_399_999_999n }), (us) => {
        const date = decodeU64(order, DataType.BIGTIMEN, us);
        expect(date.getTime()).toBe(Date.parse('1900-01-01T00:00:00Z') + Number(us / 1000n));
      }),
    );
  });

  it('a microsecond before 1970 truncates down to the previous millisecond', () => {
    const date = decodeU64('le', DataType.BIGDATETIMEN, UNIX_EPOCH_US - 1n);
    expect(date.toISOString()).toBe('1969-12-31T23:59:59.999Z');
  });
});

describe('numeric(38, s)', () => {
  const MAX = 10n ** 38n - 1n;

  /** The value as ASE sends it for numeric(38, s): sign, then a 16-byte magnitude. */
  function bytes(negative: boolean, magnitude: bigint): Buffer {
    const hex = magnitude.toString(16).padStart(32, '0');
    return Buffer.concat([Buffer.from([17, negative ? 1 : 0]), Buffer.from(hex, 'hex')]);
  }

  /** An independent rendering: integer and fraction parts by division. */
  function expected(negative: boolean, magnitude: bigint, scale: number): string {
    const unit = 10n ** BigInt(scale);
    const whole = (magnitude / unit).toString();
    const fraction = (magnitude % unit).toString().padStart(scale, '0');
    const sign = negative && magnitude !== 0n ? '-' : '';
    return scale === 0 ? sign + whole : `${sign}${whole}.${fraction}`;
  }

  it.each(Array.from({ length: 39 }, (_, scale) => scale))(
    'scale %i: ±(10^38 - 1) and the smallest step are exact',
    (scale) => {
      const format = numeric(DataType.NUMN, 17, 38, scale);
      for (const [negative, magnitude] of [
        [false, MAX],
        [true, MAX],
        [false, 1n],
        [true, 1n],
        [false, 0n],
      ] as const) {
        const value = decodeBytes('le', format, bytes(negative, magnitude));
        expect(value).toBe(expected(negative, magnitude, scale));
        expect(value).not.toMatch(/^-0(\.0*)?$/);
      }
    },
  );

  it('decodes every magnitude and scale exactly', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.bigInt({ min: 0n, max: MAX }),
        fc.integer({ min: 0, max: 38 }),
        (negative, magnitude, scale) => {
          const format = numeric(DataType.NUMN, 17, 38, scale);
          const reader = new ByteReader('le');
          reader.push(bytes(negative, magnitude));
          const value = readValue(
            reader,
            { status: 0, userType: 10, ...format },
            createParseContext('le'),
          );
          expect(value).toBe(expected(negative, magnitude, scale));
        },
      ),
    );
  });
});
