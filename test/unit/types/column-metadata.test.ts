// Column metadata from row-format columns: the SQL type's name from the
// usertype or else the datatype (02 §2.2-2.4), and the status bits
// (03 §5.1). The captures in result-captures.test.ts check real formats.

import { describe, expect, it } from 'vitest';
import { type ColumnFormat, ColumnStatus } from '../../../src/protocol/tokens/rowfmt.ts';
import { columnMetadata, typeName } from '../../../src/types/column-metadata.ts';
import { DataType } from '../../../src/types/datatypes.ts';

function column(fields: Partial<ColumnFormat> & Pick<ColumnFormat, 'dataType'>): ColumnFormat {
  return { label: '', status: 0, userType: 0, locale: '', ...fields };
}

describe('typeName', () => {
  it('names a system usertype, whatever datatype it arrived as', () => {
    // Capability downgrades keep the usertype (02 §2.4).
    expect(typeName(column({ dataType: DataType.NUMN, userType: 43, length: 9 }))).toBe('bigint');
    expect(typeName(column({ dataType: DataType.DATETIMN, userType: 37, length: 8 }))).toBe('date');
    expect(typeName(column({ dataType: DataType.IMAGE, userType: 20 }))).toBe('image');
    expect(typeName(column({ dataType: DataType.LONGBINARY, userType: 35 }))).toBe('univarchar');
    expect(typeName(column({ dataType: DataType.LONGCHAR, userType: 1 }))).toBe('char');
  });

  it('names an alias type by its base type, as jConnect does', () => {
    expect(typeName(column({ dataType: DataType.VARCHAR, userType: 18 }))).toBe('varchar');
    expect(typeName(column({ dataType: DataType.VARBINARY, userType: 80 }))).toBe('varbinary');
    expect(typeName(column({ dataType: DataType.CHAR, userType: 24 }))).toBe('char');
  });

  it('falls back to the datatype for a user-defined type or usertype 0', () => {
    expect(typeName(column({ dataType: DataType.NUMN, userType: 101 }))).toBe('numeric');
    expect(typeName(column({ dataType: DataType.LONGCHAR, userType: 102 }))).toBe('varchar');
    expect(typeName(column({ dataType: DataType.FLT8 }))).toBe('float');
    expect(typeName(column({ dataType: DataType.UINT2 }))).toBe('unsigned smallint');
  });

  it('reads the "N" types by their format length', () => {
    const n = (dataType: number, length: number) => typeName(column({ dataType, length }));
    expect([1, 2, 4, 8].map((length) => n(DataType.INTN, length))).toEqual([
      'tinyint',
      'smallint',
      'int',
      'bigint',
    ]);
    expect([2, 4, 8].map((length) => n(DataType.UINTN, length))).toEqual([
      'unsigned smallint',
      'unsigned int',
      'unsigned bigint',
    ]);
    expect([n(DataType.FLTN, 4), n(DataType.FLTN, 8)]).toEqual(['real', 'float']);
    expect([n(DataType.MONEYN, 4), n(DataType.MONEYN, 8)]).toEqual(['smallmoney', 'money']);
    expect([n(DataType.DATETIMN, 4), n(DataType.DATETIMN, 8)]).toEqual([
      'smalldatetime',
      'datetime',
    ]);
    // A parameter echo can carry any length, 0 for NULL (02 §2.4): the widest reading.
    expect(n(DataType.INTN, 0)).toBe('bigint');
  });

  it('names BLOB columns by their blob type, LOB locators included', () => {
    const blob = (blobType: number) => typeName(column({ dataType: DataType.BLOB, blobType }));
    expect([6, 7, 8].map(blob)).toEqual(['text_locator', 'image_locator', 'unitext_locator']);
    expect([1, 2, 3, 4, 5].map(blob)).toEqual(['java', 'java', 'text', 'image', 'unitext']);
  });
});

describe('columnMetadata', () => {
  it('spells out the status bits and keeps the type information', () => {
    const format = column({
      label: 'id',
      status:
        ColumnStatus.IDENTITY |
        ColumnStatus.NULL_ALLOWED |
        ColumnStatus.UPDATABLE |
        ColumnStatus.HIDDEN,
      userType: 10,
      dataType: DataType.NUMN,
      length: 4,
      precision: 5,
      scale: 0,
    });
    expect(columnMetadata(format, 3)).toEqual({
      index: 3,
      name: 'id',
      type: 'numeric',
      wireType: DataType.NUMN,
      userType: 10,
      length: 4,
      precision: 5,
      scale: 0,
      nullable: true,
      identity: true,
      updatable: true,
      hidden: true,
    });
  });

  it('names a column by its label, else by its column name', () => {
    const wide = { catalog: 'master', schema: 'dbo', table: 'sysdatabases', column: 'name' };
    const unaliased = columnMetadata(column({ dataType: DataType.INT4, ...wide }), 0);
    expect(unaliased).toMatchObject({
      name: 'name',
      catalog: 'master',
      schema: 'dbo',
      table: 'sysdatabases',
      baseColumn: 'name',
    });
    const aliased = columnMetadata(column({ label: 'db', dataType: DataType.INT4, ...wide }), 0);
    expect(aliased).toMatchObject({ name: 'db', baseColumn: 'name' });
  });

  it('gives an expression no catalog, schema, table or base column', () => {
    const expression = column({
      label: 'one',
      catalog: '',
      schema: '',
      table: '',
      column: 'one',
      dataType: DataType.INT4,
    });
    const metadata = columnMetadata(expression, 0);
    expect(['catalog', 'schema', 'table', 'baseColumn'].filter((k) => k in metadata)).toEqual([]);
    expect(metadata.name).toBe('one');
  });
});
