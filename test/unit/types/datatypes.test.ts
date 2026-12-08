import { describe, expect, it } from 'vitest';
import { AseError } from '../../../src/errors.ts';
import { type ByteOrder, ByteReader } from '../../../src/protocol/bytes/byte-reader.ts';
import { ByteWriter } from '../../../src/protocol/bytes/byte-writer.ts';
import { createParseContext } from '../../../src/protocol/tokens/token-stream-parser.ts';
import {
  DataType,
  type DataTypeName,
  dataTypeName,
  describeFormat,
  isUnicodeLongBinary,
  readTypeInfo,
  type TypeInfo,
  UserType,
} from '../../../src/types/datatypes.ts';
import { parseAllSplits } from '../../helpers/chunked.ts';

const ORDERS: readonly ByteOrder[] = ['le', 'be'];

/** Reads the type info written by `write`, with the input fed in every chunking. */
function read(order: ByteOrder, dataType: number, write: (w: ByteWriter) => void): TypeInfo {
  const w = new ByteWriter(order);
  write(w);
  const bytes = w.toBuffer();
  return parseAllSplits(bytes, (chunks) => {
    const reader = new ByteReader(order);
    for (const chunk of chunks) reader.push(chunk);
    const info = readTypeInfo(reader, dataType, createParseContext(order));
    expect(reader.available()).toBe(0);
    return info;
  });
}

// The length-information classes of docs/protocol/02 §2.1, written out.
const FIXED: readonly DataTypeName[] = [
  'INT1',
  'INT2',
  'INT4',
  'INT8',
  'UINT2',
  'UINT4',
  'UINT8',
  'SINT1',
  'FLT4',
  'FLT8',
  'BIT',
  'MONEY',
  'SHORTMONEY',
  'DATETIME',
  'SHORTDATE',
  'DATE',
  'TIME',
  'INTERVAL',
  'VOID',
];
const LENGTH1: readonly DataTypeName[] = [
  'INTN',
  'UINTN',
  'FLTN',
  'MONEYN',
  'DATETIMN',
  'DATEN',
  'TIMEN',
  'CHAR',
  'VARCHAR',
  'BINARY',
  'VARBINARY',
  'SENSITIVITY',
  'BOUNDARY',
];
const TEXTPTR: readonly DataTypeName[] = ['TEXT', 'IMAGE', 'UNITEXT', 'XML'];

describe.each(ORDERS)('readTypeInfo (%s)', (order) => {
  it.each(FIXED)('%s: no length information', (name) => {
    expect(read(order, DataType[name], () => {})).toEqual({ dataType: DataType[name] });
  });

  it.each(LENGTH1)('%s: a u8 length', (name) => {
    expect(read(order, DataType[name], (w) => w.u8(255))).toEqual({
      dataType: DataType[name],
      length: 255,
    });
  });

  it.each(['NUMN', 'DECN'] as const)('%s: length, precision and scale', (name) => {
    expect(read(order, DataType[name], (w) => w.u8(17).u8(38).u8(10))).toEqual({
      dataType: DataType[name],
      length: 17,
      precision: 38,
      scale: 10,
    });
  });

  it.each(['BIGDATETIMEN', 'BIGTIMEN'] as const)('%s: length and fraction digits', (name) => {
    expect(read(order, DataType[name], (w) => w.u8(8).u8(6))).toEqual({
      dataType: DataType[name],
      length: 8,
      scale: 6,
    });
  });

  it.each(['LONGCHAR', 'LONGBINARY'] as const)('%s: a u32 length', (name) => {
    expect(read(order, DataType[name], (w) => w.u32(0x7fffffff))).toEqual({
      dataType: DataType[name],
      length: 0x7fffffff,
    });
  });

  it.each(TEXTPTR)('%s: a u32 length and the table name', (name) => {
    const info = read(order, DataType[name], (w) => w.u32(32768).u16(3).bytes(Buffer.from('#tt')));
    expect(info).toEqual({ dataType: DataType[name], length: 32768, tableName: '#tt' });
    // A computed value has no table (02 §2.1).
    expect(read(order, DataType[name], (w) => w.u32(100).u16(0))).toEqual({
      dataType: DataType[name],
      length: 100,
      tableName: '',
    });
  });

  it('BLOB: the blob type and class id, whose length is there even when 0', () => {
    expect(read(order, DataType.BLOB, (w) => w.u8(6).u16(0))).toEqual({
      dataType: DataType.BLOB,
      blobType: 6,
      classId: '',
    });
    expect(read(order, DataType.BLOB, (w) => w.u8(1).u16(4).bytes(Buffer.from('a.Bc')))).toEqual({
      dataType: DataType.BLOB,
      blobType: 1,
      classId: 'a.Bc',
    });
  });
});

describe('readTypeInfo', () => {
  it('has a layout for every datatype but the storage-only BIGDATETIME and BIGTIME', () => {
    const classified = [
      ...FIXED,
      ...LENGTH1,
      'NUMN',
      'DECN',
      'BIGDATETIMEN',
      'BIGTIMEN',
      'LONGCHAR',
      'LONGBINARY',
      ...TEXTPTR,
      'BLOB',
    ];
    const rest = Object.keys(DataType).filter((name) => !classified.includes(name));
    expect(rest.sort()).toEqual(['BIGDATETIME', 'BIGTIME']);
  });

  it.each(
    [0x00, 0x99, DataType.BIGDATETIME, DataType.BIGTIME].map((code) => [dataTypeName(code), code]),
  )('rejects %s, having no layout for it', (_, dataType) => {
    const reader = new ByteReader('le');
    reader.push(Buffer.alloc(8));
    let thrown: unknown;
    try {
      readTypeInfo(reader, dataType, createParseContext('le'));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AseError);
    expect((thrown as AseError).code).toBe('EPROTOCOL');
    expect((thrown as AseError).message).toBe(
      `no known type information layout for datatype ${dataTypeName(dataType)}`,
    );
  });
});

describe('dataTypeName', () => {
  it('names the datatypes, and the rest by code', () => {
    expect(dataTypeName(0x38)).toBe('INT4');
    expect(dataTypeName(0xe1)).toBe('LONGBINARY');
    expect(dataTypeName(0x99)).toBe('DATATYPE_0x99');
    expect(dataTypeName(0x01)).toBe('DATATYPE_0x01');
  });

  it('gives every datatype its own code', () => {
    const codes = Object.values(DataType);
    expect(new Set(codes).size).toBe(codes.length);
  });
});

describe('describeFormat', () => {
  it.each([
    [{ dataType: DataType.INTN, length: 8 }, 0, 'INTN(8)'],
    [{ dataType: DataType.UINTN, length: 4 }, 0, 'UINTN(4)'],
    [{ dataType: DataType.FLTN, length: 8 }, 0, 'FLTN(8)'],
    [{ dataType: DataType.NUMN, length: 6, precision: 10, scale: 2 }, 0, 'NUMN(10, 2)'],
    [{ dataType: DataType.VARCHAR, length: 255 }, 0, 'VARCHAR'],
    [{ dataType: DataType.DATEN, length: 4 }, 0, 'DATEN'],
    [{ dataType: DataType.BLOB, blobType: 3, classId: '' }, 0, 'BLOB 3'],
    [{ dataType: DataType.LONGBINARY, length: 10 }, 0, 'LONGBINARY'],
    [{ dataType: DataType.LONGBINARY, length: 10 }, UserType.UNIVARCHAR, 'LONGBINARY usertype 35'],
  ])('%o, usertype %i: %s', (info, userType, text) => {
    expect(describeFormat(info, userType)).toBe(text);
  });
});

describe('isUnicodeLongBinary', () => {
  it('is LONGBINARY with usertype 34 or 35', () => {
    const info = { dataType: DataType.LONGBINARY, length: 10 };
    expect(isUnicodeLongBinary(info, UserType.UNICHAR)).toBe(true);
    expect(isUnicodeLongBinary(info, UserType.UNIVARCHAR)).toBe(true);
    expect(isUnicodeLongBinary(info, 0)).toBe(false);
    expect(isUnicodeLongBinary(info, UserType.BINARY)).toBe(false);
    expect(
      isUnicodeLongBinary({ dataType: DataType.VARBINARY, length: 10 }, UserType.UNICHAR),
    ).toBe(false);
  });
});
