// The differential runner's own logic (test/differential/), which needs
// no server: a normaliser that hid a difference would make the
// differential tests pass for the wrong reason.

import { describe, expect, it } from 'vitest';
import type { ColumnMetadata } from '../../../src/index.ts';
import { CORPUS } from '../../differential/corpus.ts';
import { parseCorpusOutput } from '../../differential/jconnect.ts';
import {
  columnDifferences,
  jdbcTypeName,
  NORMALISATIONS,
  normalise,
  plainDecimal,
  trimFraction,
} from '../../differential/normalise.ts';

function column(overrides: Partial<ColumnMetadata>): ColumnMetadata {
  return {
    index: 0,
    name: 'c',
    type: 'int',
    wireType: 0x38,
    userType: 7,
    nullable: false,
    identity: false,
    updatable: false,
    hidden: false,
    ...overrides,
  };
}

const utf8 = { csExpansion: 2 };

describe('plainDecimal', () => {
  it.each([
    ['0E-10', '0.0000000000'],
    ['1.23E-8', '0.0000000123'],
    ['-1.23E-8', '-0.0000000123'],
    ['1E-38', `0.${'0'.repeat(37)}1`],
    ['-0.01', '-0.01'],
    ['0.0000', '0.0000'],
    ['123.45', '123.45'],
    ['-922337203685477.5808', '-922337203685477.5808'],
    ['99999999999999999999999999999999999999', '99999999999999999999999999999999999999'],
    ['1E+3', '1000'],
    ['1.5E+1', '15'],
  ])('%s is %s', (text, plain) => {
    expect(plainDecimal(text)).toBe(plain);
  });

  it('rejects what is no BigDecimal', () => {
    expect(() => plainDecimal('1,5')).toThrow(TypeError);
  });
});

describe('trimFraction', () => {
  it.each([
    ['2026-01-02 03:04:00.0', '2026-01-02 03:04:00'],
    ['2026-01-02 03:04:00', '2026-01-02 03:04:00'],
    ['2026-01-02 03:04:05.120', '2026-01-02 03:04:05.12'],
    ['03:04:05.000001', '03:04:05.000001'],
    ['00:00:00.000000', '00:00:00'],
    ['2026-01-02', '2026-01-02'],
  ])('%s is %s', (text, trimmed) => {
    expect(trimFraction(text)).toBe(trimmed);
  });
});

describe('normalise', () => {
  it('compares floats as the doubles they read as, -0 apart', () => {
    const real = column({ type: 'real' });
    expect(normalise(real, 1.100000023841858, '1.100000023841858')).toEqual([
      '1.100000023841858',
      '1.100000023841858',
    ]);
    const float = column({ type: 'float' });
    expect(normalise(float, -2.25e100, '-2.25E100')).toEqual(['-2.25e+100', '-2.25e+100']);
    expect(normalise(float, -0, '0.0')).toEqual(['-0', '0']);
  });

  it('keeps every digit of 64-bit integers and decimals', () => {
    expect(normalise(column({ type: 'bigint' }), 2n ** 63n - 1n, '9223372036854775807')).toEqual([
      '9223372036854775807',
      '9223372036854775807',
    ]);
    expect(normalise(column({ type: 'numeric' }), '0.0000000000', '0E-10')).toEqual([
      '0.0000000000',
      '0.0000000000',
    ]);
  });

  it('drops trailing zeros of a fraction, and the leading blank of a bigtime', () => {
    expect(
      normalise(column({ type: 'smalldatetime' }), '2026-01-02 03:04:00', '2026-01-02 03:04:00.0'),
    ).toEqual(['2026-01-02 03:04:00', '2026-01-02 03:04:00']);
    expect(normalise(column({ type: 'bigtime' }), '03:04:05.000001', ' 03:04:05.000001')).toEqual([
      '03:04:05.000001',
      '03:04:05.000001',
    ]);
    // A wrong millisecond still differs.
    const [ours, theirs] = normalise(
      column({ type: 'datetime' }),
      '2026-01-02 03:04:05.003',
      '2026-01-02 03:04:05.004',
    );
    expect(ours).not.toBe(theirs);
  });

  it('drops trailing blanks of nullable char values only', () => {
    const nullable = column({ type: 'char', nullable: true });
    expect(normalise(nullable, 'ab', 'ab   ')).toEqual(['ab', 'ab']);
    expect(normalise(nullable, ' ', '     ')).toEqual(['', '']);
    const notNull = column({ type: 'char', nullable: false });
    const [ours, theirs] = normalise(notNull, 'ab', 'ab   ');
    expect(ours).not.toBe(theirs);
    // varchar keeps them.
    const varchar = column({ type: 'varchar', nullable: true });
    expect(normalise(varchar, 'a  ', 'a  ')).toEqual(['a  ', 'a  ']);
    expect(normalise(varchar, 'a', 'a  ')[0]).not.toBe('a  ');
  });

  it('compares bytes as hex, and bits as 1 and 0', () => {
    expect(normalise(column({ type: 'image' }), Buffer.from([1, 0xab]), '01ab')).toEqual([
      '01ab',
      '01ab',
    ]);
    expect(normalise(column({ type: 'bit' }), true, '1')).toEqual(['1', '1']);
  });

  it('leaves NULL alone, and fails on a value of the wrong JS type', () => {
    expect(normalise(column({ type: 'int' }), null, null)).toEqual([null, null]);
    expect(normalise(column({ type: 'int' }), 1, null)).toEqual(['1', null]);
    expect(() => normalise(column({ type: 'int' }), '1', '1')).toThrow(TypeError);
  });

  it('fails on a type the table lacks', () => {
    expect(NORMALISATIONS.xml).toBeUndefined();
    expect(() => normalise(column({ type: 'xml' }), 'x', 'x')).toThrow(/NORMALISATIONS/);
  });
});

describe('type names', () => {
  it.each([
    [column({ type: 'float' }), 'double precision'],
    [column({ type: 'char', length: 10 }), 'char'],
    [column({ type: 'char', length: 510 }), 'char'],
    [column({ type: 'char', length: 512 }), 'varchar'],
    [column({ type: 'binary', length: 255 }), 'binary'],
    [column({ type: 'binary', length: 300 }), 'varbinary'],
    [column({ type: 'char', userType: 24, nullable: true, length: 8 }), 'varchar'],
    [column({ type: 'char', userType: 24, nullable: false, length: 8 }), 'char'],
    [column({ type: 'unsigned int' }), 'unsigned int'],
  ])('%o is %s to jConnect', (c, name) => {
    expect(jdbcTypeName(c, utf8)).toBe(name);
  });

  it('compares precision and scale for exact numerics only', () => {
    const jdbc = {
      name: 'c',
      type: 'numeric',
      jdbcType: 2,
      precision: 10,
      scale: 2,
      nullable: false,
    };
    const ours = column({ type: 'numeric', precision: 10, scale: 3 });
    expect(columnDifferences(ours, jdbc, utf8)).toEqual(['scale: ours 3, jConnect 2']);
    const int = column({ type: 'int' });
    expect(columnDifferences(int, { ...jdbc, type: 'int', nullable: true }, utf8)).toEqual([
      'nullable: ours false, jConnect true',
    ]);
  });
});

describe('parseCorpusOutput', () => {
  const resultSet = JSON.stringify({
    columns: [{ name: 'a', type: 'int', jdbcType: 4, precision: 10, scale: 0, nullable: false }],
    rows: [['1']],
  });

  it("splits the output into each case's events", () => {
    const out = [
      '{"case":0}',
      resultSet,
      '{"updateCount":1}',
      '{"case":1}',
      '{"error":{"code":208,"sqlState":"42S02","message":"x not found"}}',
      '{"case":2}',
      '',
    ].join('\n');
    expect(parseCorpusOutput(out, 3)).toEqual([
      [{ resultSet: JSON.parse(resultSet) }, { updateCount: 1 }],
      [{ error: { code: 208, sqlState: '42S02', message: 'x not found' } }],
      [],
    ]);
  });

  it('fails on a failed run, missing cases or stray output', () => {
    expect(() => parseCorpusOutput('  SQLException: 0 JZ006 no connection', 1)).toThrow(/JZ006/);
    expect(() => parseCorpusOutput('{"case":0}', 2)).toThrow(/1 of 2/);
    expect(() => parseCorpusOutput('{"case":1}', 2)).toThrow(/out of order/);
    expect(() => parseCorpusOutput(resultSet, 1)).toThrow(/before the first case/);
    expect(() => parseCorpusOutput('{"case":0}\n{"what":1}', 1)).toThrow(/unexpected/);
  });
});

describe('the corpus', () => {
  it('has unique names, and no line that would end a case early', () => {
    expect(new Set(CORPUS.map((c) => c.name)).size).toBe(CORPUS.length);
    for (const { sql } of CORPUS) expect(sql).not.toMatch(/^go[ \t]*\r?$/m);
  });

  it('keeps to Latin-1 in its SQL text, which is all jConnect can send to iso_1', () => {
    const beyond = (sql: string): string[] =>
      [...sql].filter((ch) => (ch.codePointAt(0) ?? 0) > 0xff);
    for (const { name, sql } of CORPUS) expect([name, beyond(sql)]).toEqual([name, []]);
  });
});
