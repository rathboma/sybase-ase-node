// The differential runner's own logic (test/differential/), which needs
// no server: a normaliser that hid a difference would make the
// differential tests pass for the wrong reason.

import { describe, expect, it } from 'vitest';
import type { ColumnMetadata } from '../../../src/index.ts';
import { CORPUS } from '../../differential/corpus.ts';
import type { JdbcColumn } from '../../differential/jconnect.ts';
import { parseCorpusOutput } from '../../differential/jconnect.ts';
import {
  columnDifferences,
  expectedTypeName,
  fixFraction,
  NORMALISATIONS,
  normalise,
  plainDecimal,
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

describe('fixFraction', () => {
  it.each([
    ['2026-01-02 03:04:00.0', 3, '2026-01-02 03:04:00.000'],
    ['2026-01-02 03:04:00.0', 0, '2026-01-02 03:04:00'],
    ['2026-01-02 03:04:00', 3, '2026-01-02 03:04:00.000'],
    ['2026-01-02 03:04:05.12', 3, '2026-01-02 03:04:05.120'],
    ['03:04:05.000001', 6, '03:04:05.000001'],
    ['00:00:00.000000', 6, '00:00:00.000000'],
    ['2026-01-02', 0, '2026-01-02'],
    // More precise than the type: left as it is, to differ.
    ['03:04:05.1234', 3, '03:04:05.1234'],
    ['2026-01-02 03:04:30.5', 0, '2026-01-02 03:04:30.5'],
  ])('%s to %i digits is %s', (text, digits, fixed) => {
    expect(fixFraction(text, digits)).toBe(fixed);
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
    expect(normalise(float, -0, '-0.0')).toEqual(['-0', '-0']);
    expect(normalise(float, 1e7, '1.0E7')).toEqual(['10000000', '10000000']);
    expect(() => normalise(float, 0, '')).toThrow(TypeError);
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

  it("writes jConnect's fractions to the type's digits, and checks ours exactly", () => {
    expect(
      normalise(column({ type: 'smalldatetime' }), '2026-01-02 03:04:00', '2026-01-02 03:04:00.0'),
    ).toEqual(['2026-01-02 03:04:00', '2026-01-02 03:04:00']);
    expect(
      normalise(column({ type: 'datetime' }), '2026-01-02 03:04:00.000', '2026-01-02 03:04:00.0'),
    ).toEqual(['2026-01-02 03:04:00.000', '2026-01-02 03:04:00.000']);
    expect(normalise(column({ type: 'bigtime' }), '03:04:05.000001', ' 03:04:05.000001')).toEqual([
      '03:04:05.000001',
      '03:04:05.000001',
    ]);
    // A wrong millisecond differs, and so does a fraction of the wrong length.
    const differ = (type: ColumnMetadata['type'], ours: string, theirs: string): void => {
      const [a, b] = normalise(column({ type }), ours, theirs);
      expect(a).not.toBe(b);
    };
    differ('datetime', '2026-01-02 03:04:05.003', '2026-01-02 03:04:05.004');
    differ('datetime', '2026-01-02 03:04:00', '2026-01-02 03:04:00.0');
    differ('bigdatetime', '2026-01-02 03:04:05.120', '2026-01-02 03:04:05.12');
    differ('time', '03:04:05.12', '03:04:05.120');
  });

  it("drops trailing blanks of jConnect's nullable char values only", () => {
    const nullable = column({ type: 'char', nullable: true });
    expect(normalise(nullable, 'ab', 'ab   ')).toEqual(['ab', 'ab']);
    // An empty one is a single blank for the driver.
    expect(normalise(nullable, ' ', '     ')).toEqual([' ', ' ']);
    // Ours are checked as they are.
    expect(normalise(nullable, 'ab ', 'ab   ')).toEqual(['ab ', 'ab']);
    const notNull = column({ type: 'char', nullable: false });
    const [ours, theirs] = normalise(notNull, 'ab', 'ab   ');
    expect(ours).not.toBe(theirs);
    // varchar keeps them.
    const varchar = column({ type: 'varchar', nullable: true });
    expect(normalise(varchar, 'a  ', 'a  ')).toEqual(['a  ', 'a  ']);
    expect(normalise(varchar, 'a', 'a  ')).toEqual(['a', 'a  ']);
  });

  it("drops trailing zero bytes of jConnect's nullable binary values only", () => {
    const nullable = column({ type: 'binary', nullable: true });
    expect(normalise(nullable, Buffer.from([1]), '01000000')).toEqual(['01', '01']);
    expect(normalise(nullable, Buffer.from([0]), '00000000')).toEqual(['00', '00']);
    expect(normalise(nullable, Buffer.from([1, 0]), '01000000')).toEqual(['0100', '01']);
    const notNull = column({ type: 'binary', nullable: false });
    expect(normalise(notNull, Buffer.from([1]), '01000000')).toEqual(['01', '01000000']);
    const varbinary = column({ type: 'varbinary', nullable: true });
    expect(normalise(varbinary, Buffer.from([1]), '0100')).toEqual(['01', '0100']);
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
  const jdbc = (type: string, nullable = false): JdbcColumn => ({
    name: 'c',
    type,
    jdbcType: 0,
    precision: 0,
    scale: 0,
    nullable,
  });

  it.each([
    [column({ type: 'float' }), 'double precision', 'float'],
    [column({ type: 'char', userType: 1, length: 10 }), 'char', 'char'],
    [column({ type: 'char', userType: 1, length: 510 }), 'char', 'char'],
    [column({ type: 'char', userType: 1, length: 512 }), 'varchar', 'char'],
    [column({ type: 'binary', userType: 3, length: 300 }), 'varbinary', 'binary'],
    [column({ type: 'char', userType: 24, nullable: true, length: 8 }), 'varchar', 'char'],
    [column({ type: 'char', userType: 24, nullable: false, length: 8 }), 'char', 'char'],
    [column({ type: 'unsigned int' }), 'unsigned int', 'unsigned int'],
  ])('%o, named %s by jConnect, is %s', (c, theirs, ours) => {
    expect(expectedTypeName(c, jdbc(theirs, c.nullable), utf8)).toBe(ours);
    expect(columnDifferences(c, jdbc(theirs, c.nullable), utf8)).toEqual([]);
  });

  it("checks the driver's own name where jConnect's differs", () => {
    // A binary(300) the driver called varbinary, as jConnect does, is wrong (D25).
    const wrong = column({ type: 'varbinary', userType: 3, length: 300 });
    expect(columnDifferences(wrong, jdbc('varbinary'), utf8)).toEqual([
      'type: ours varbinary, expected binary (jConnect varbinary)',
    ]);
    // A varchar of over 255 bytes is varchar to both.
    const varchar = column({ type: 'varchar', userType: 2, length: 600 });
    expect(columnDifferences(varchar, jdbc('varchar'), utf8)).toEqual([]);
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

  it('gives every temp table a name no other case uses', () => {
    const owners = new Map<string, string>();
    for (const { name, sql } of CORPUS) {
      for (const [, table = ''] of sql.matchAll(/create table (#\w+)/g)) {
        expect([table, owners.get(table) ?? name]).toEqual([table, name]);
        owners.set(table, name);
      }
    }
    expect(owners.size).toBeGreaterThan(50);
  });

  it('keeps to Latin-1 in its SQL text, which is all jConnect can send to iso_1', () => {
    const beyond = (sql: string): string[] =>
      [...sql].filter((ch) => (ch.codePointAt(0) ?? 0) > 0xff);
    for (const { name, sql } of CORPUS) expect([name, beyond(sql)]).toEqual([name, []]);
  });
});
