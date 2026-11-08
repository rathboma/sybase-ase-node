import { runInNewContext } from 'node:vm';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AseError } from '../../../src/errors.ts';
import {
  bindParameters,
  MAX_PARAMETERS,
  type Params,
  parameterPrefix,
  position,
  scanSql,
} from '../../../src/sql/placeholders.ts';

function rewrite(sql: string, params: Params): string {
  return bindParameters(sql, params).sql;
}

function paramError(run: () => unknown): AseError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(AseError);
    expect((error as AseError).code).toBe('EPARAM');
    return error as AseError;
  }
  throw new Error('expected an EPARAM error');
}

describe('scanSql', () => {
  it('reads strings, quoted and bracketed identifiers with their doubled-quote escapes', () => {
    const text = `'it''s ?' "a?""b" [c?]]d] ?`;
    const scan = scanSql(text);
    expect(scan.skipped.map((span) => [span.kind, text.slice(span.start, span.end)])).toEqual([
      ['string literal', `'it''s ?'`],
      ['quoted identifier or string', `"a?""b"`],
      ['bracketed identifier', '[c?]]d]'],
    ]);
    expect(scan.positional.map((p) => p.start)).toEqual([text.length - 1]);
  });

  it("gives a backslash no meaning in a string (LIVE: `select 'a\\'` is a\\)", () => {
    const scan = scanSql(`select 'a\\', ?`);
    expect(scan.skipped[0]).toMatchObject({ start: 7, end: 11, closed: true });
    expect(scan.positional).toHaveLength(1);
  });

  it('ends a -- comment at \\n only, and starts one with no space after it (LIVE)', () => {
    expect(scanSql('select ? -- what?\n, ?').positional).toHaveLength(2);
    expect(scanSql('select 1--?\n, ?').positional).toHaveLength(1);
    expect(scanSql('select ? -- c?\r, ?').positional).toHaveLength(1);
    expect(scanSql('select ? -- c?\r\n, ?').positional).toHaveLength(2);
    const text = 'select ? -- to the end ?';
    expect(scanSql(text).skipped).toEqual([
      { kind: 'line comment', start: 9, end: text.length, closed: true },
    ]);
  });

  it('nests block comments (LIVE)', () => {
    expect(scanSql('select ? /* a /* ? */ ? */ , ?').positional).toHaveLength(2);
    expect(scanSql('/**/?/*/**/*/?').positional).toHaveLength(2);
  });

  it('ignores quotes inside comments (LIVE: a */ inside quotes inside a comment ends it)', () => {
    expect(scanSql(`select ? /* it's ? */ , ?`).positional).toHaveLength(2);
    expect(scanSql(`select ? -- it's ?\n, ?`).positional).toHaveLength(2);
    const text = `select /* '*/ ?`;
    expect(scanSql(text).positional).toHaveLength(1);
    expect(scanSql(`select /* "*/ ?`).positional).toHaveLength(1);
  });

  it('starts no comment inside literals and identifiers (LIVE)', () => {
    expect(scanSql(`select '--', ?, '/*', ?`).positional).toHaveLength(2);
    expect(scanSql('select [a--b] = ?, "a/*b" = ?').positional).toHaveLength(2);
  });

  it('takes a lone - or / as code', () => {
    expect(scanSql('select 1 - ? / ? * ?').positional).toHaveLength(3);
    expect(scanSql('select 4/?').positional).toHaveLength(1);
  });

  it('runs an unclosed literal or comment to the end of the text', () => {
    for (const [text, kind] of [
      [`select ?, 'abc ?`, 'string literal'],
      ['select ?, "abc ?', 'quoted identifier or string'],
      ['select ?, [abc ?', 'bracketed identifier'],
      ['select ?, /* a /* b */ ?', 'block comment'],
      [`select ?, 'it''`, 'string literal'],
    ] as const) {
      const scan = scanSql(text);
      expect(scan.positional).toHaveLength(1);
      expect(scan.skipped).toEqual([{ kind, start: 10, end: text.length, closed: false }]);
    }
  });

  it('finds :name placeholders, but not after a word character or another colon', () => {
    const names = (text: string) => scanSql(text).named.map((p) => p.name);
    expect(names('select :a, :b_2, :_c from t where x=:a')).toEqual(['a', 'b_2', '_c', 'a']);
    expect(names('lbl:select :x')).toEqual(['x']); // LIVE: `lbl:select 1` is a label
    expect(names('select a::b, ::c, 1:d, @v:e, #t:f, $g:h')).toEqual([]);
    expect(names('select : a, :1, :-x, :')).toEqual([]);
    expect(names(':first')).toEqual(['first']);
    expect(names('select :名前, :é1, :x́')).toEqual(['名前', 'é1', 'x́']);
    expect(names('select :x$y, :a:b')).toEqual(['x', 'a']);
    expect(names(`select ':a', ":b", [:c], :d -- :e\n/* :f */`)).toEqual(['d']);
  });

  it('collects the variables the code mentions, lowercased', () => {
    const scan = scanSql(`declare @P1 int, @x$y int select @@spid, @ -- @p2\n'@p3'`);
    expect([...scan.variables].sort()).toEqual(['@', '@@spid', '@p1', '@x$y']);
  });
});

describe('bindParameters with an array', () => {
  it('names each ? @p1, @p2... in order', () => {
    expect(bindParameters('select ? as a, ? as b', [1, 'two'])).toEqual({
      sql: 'select @p1 as a, @p2 as b',
      params: [
        { name: '@p1', key: 0, value: 1 },
        { name: '@p2', key: 1, value: 'two' },
      ],
    });
  });

  it('leaves literals, identifiers and comments alone', () => {
    expect(
      rewrite(`select 'it''s ?', "?", [?] /* ? /* ? */ */ -- ?\n, ? from t where a = ?`, [1, 2]),
    ).toBe(`select 'it''s ?', "?", [?] /* ? /* ? */ */ -- ?\n, @p1 from t where a = @p2`);
  });

  it('leaves native variables, labels and colons that start no name alone', () => {
    expect(rewrite('lbl: declare @x int select @x = ?, @@spid, a::b, 1:c', [1])).toBe(
      'lbl: declare @x int select @x = @p1, @@spid, a::b, 1:c',
    );
  });

  it('rejects a :name, which ASE would take as a syntax error (LIVE)', () => {
    expect(paramError(() => bindParameters('select :a, ?', [1])).message).toBe(
      'the SQL has a :a placeholder (line 1, column 8) but the values are an array: write ?, or pass the values as an object',
    );
    expect(paramError(() => bindParameters('select * from t where id = :id', [5])).message).toBe(
      'the SQL has 0 ? placeholders but 1 value was given; the SQL has a :id placeholder (line 1, column 28) but the values are an array: write ?, or pass the values as an object',
    );
  });

  it('puts a space between a parameter and a word it would run into', () => {
    expect(rewrite('select?', [1])).toBe('select @p1');
    expect(rewrite('where a=?and b=1', [1])).toBe('where a=@p1 and b=1');
    expect(rewrite('select ?1', [1])).toBe('select @p1 1');
    expect(rewrite('select @?, #?, $?, é?', [1, 2, 3, 4])).toBe(
      'select @ @p1, # @p2, $ @p3, é @p4',
    );
    expect(rewrite('select (?),?=?', [1, 2, 3])).toBe('select (@p1),@p2=@p3');
    expect(rewrite('?', [1])).toBe('@p1');
    expect(rewrite('select ??', [1, 2])).toBe('select @p1 @p2');
  });

  it('returns the SQL as it is when there are no placeholders', () => {
    const sql = `select '?' -- ?`;
    expect(bindParameters(sql, [])).toEqual({ sql, params: [] });
  });

  it('keeps the values as they are, undefined and holes included', () => {
    const value = { any: 'thing' };
    // biome-ignore lint/suspicious/noSparseArray: a hole is a value too
    const params = bindParameters('select ?, ?, ?', [value, undefined, ,]).params;
    expect(params.map((p) => p.value)).toEqual([value, undefined, undefined]);
    expect(params[0]?.value).toBe(value);
  });

  it('rejects a count mismatch with EPARAM', () => {
    expect(paramError(() => bindParameters('select ?', [])).message).toBe(
      'the SQL has 1 ? placeholder but 0 values were given',
    );
    expect(paramError(() => bindParameters('select ?, ?', [1, 2, 3])).message).toBe(
      'the SQL has 2 ? placeholders but 3 values were given',
    );
    expect(paramError(() => bindParameters('select 1', [1])).message).toBe(
      'the SQL has 0 ? placeholders but 1 value was given',
    );
  });

  it('says when a ? sits inside a literal or comment', () => {
    expect(paramError(() => bindParameters(`select ?,\n '?'`, [1, 2])).message).toBe(
      `the SQL has 1 ? placeholder but 2 values were given; a ? inside a string literal (line 2, column 3) isn't a placeholder`,
    );
    expect(paramError(() => bindParameters('select 1 -- id = ?', [1])).message).toMatch(
      /a \? inside a line comment \(line 1, column 18\)/,
    );
  });

  it('says when a literal or comment is never closed', () => {
    expect(paramError(() => bindParameters(`select ?, 'abc, ?`, [1, 2])).message).toBe(
      `the SQL has 1 ? placeholder but 2 values were given; a ? inside a string literal (line 1, column 17) isn't a placeholder; a string literal starting at line 1, column 11 is never closed`,
    );
  });

  it(`allows ${MAX_PARAMETERS} parameters, and no more`, () => {
    const sql = (n: number) => `select ${Array.from({ length: n }, () => '?').join(',')}`;
    const values = Array.from({ length: MAX_PARAMETERS }, (_, k) => k);
    const bound = bindParameters(sql(MAX_PARAMETERS), values);
    expect(bound.params).toHaveLength(MAX_PARAMETERS);
    expect(bound.params.at(-1)).toEqual({
      name: `@p${MAX_PARAMETERS}`,
      key: MAX_PARAMETERS - 1,
      value: MAX_PARAMETERS - 1,
    });
    expect(paramError(() => bindParameters(sql(MAX_PARAMETERS + 1), [...values, 0])).message).toBe(
      `65536 parameters is too many: a request carries at most ${MAX_PARAMETERS}`,
    );
    expect(paramError(() => bindParameters('select 1', [...values, 0])).message).toMatch(
      /^65536 parameters is too many/,
    );
  });
});

describe('bindParameters with an object', () => {
  it('names each distinct :name by first appearance, one parameter per name', () => {
    expect(bindParameters('select :b, :a, :b', { a: 1, b: 2 })).toEqual({
      sql: 'select @p1, @p2, @p1',
      params: [
        { name: '@p1', key: 'b', value: 2 },
        { name: '@p2', key: 'a', value: 1 },
      ],
    });
  });

  it('leaves literals, identifiers, comments, labels and native variables alone', () => {
    expect(
      rewrite(`lbl: declare @x int select @x = :v, ':v', ":v", [:v], a::v -- :v\n/* :v */`, {
        v: 1,
      }),
    ).toBe(`lbl: declare @x int select @x = @p1, ':v', ":v", [:v], a::v -- :v\n/* :v */`);
  });

  it('takes Unicode names, and spaces a parameter off a word character after it', () => {
    expect(rewrite('select :名前, :x$y', { 名前: 1, x: 2 })).toBe('select @p1, @p2 $y');
    // `:b` after a name is no placeholder: it follows a word character.
    expect(rewrite('select :a:b, :a :b', { a: 1, b: 2 })).toBe('select @p1:b, @p1 @p2');
  });

  it('accepts an object with no prototype, and returns the SQL as it is with no placeholders', () => {
    const params = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
    expect(rewrite('select :a', params)).toBe('select @p1');
    expect(bindParameters('select 1', {})).toEqual({ sql: 'select 1', params: [] });
  });

  it('rejects a name with no value, listing each with its position', () => {
    expect(paramError(() => bindParameters('select :a,\n  :b, :c, :b', { a: 1 })).message).toBe(
      'no value for :b (line 2, column 3), :c (line 2, column 7)',
    );
    const many = Array.from({ length: 7 }, (_, k) => `:n${k}`).join(', ');
    expect(paramError(() => bindParameters(`select ${many}`, {})).message).toBe(
      'no value for :n0 (line 1, column 8), :n1 (line 1, column 13), :n2 (line 1, column 18), :n3 (line 1, column 23), :n4 (line 1, column 28), and 2 more',
    );
  });

  it('counts only own properties as values', () => {
    expect(paramError(() => bindParameters('select :toString', {})).message).toBe(
      'no value for :toString (line 1, column 8)',
    );
  });

  it('rejects a value the SQL never uses (ASE would reject the batch)', () => {
    expect(paramError(() => bindParameters('select :a', { a: 1, b: 2 })).message).toBe(
      `the value "b" isn't used: the SQL has no :b`,
    );
    const values = Object.fromEntries(Array.from({ length: 7 }, (_, k) => [`v${k}`, k]));
    expect(paramError(() => bindParameters('select 1', values)).message).toMatch(
      /the value "v4" isn't used: the SQL has no :v4; and 2 more values aren't used$/,
    );
  });

  it('says where an unused name sits inside a literal or comment', () => {
    expect(
      paramError(() => bindParameters(`select * from t where name like '%:q%'`, { q: 'x' }))
        .message,
    ).toBe(
      `the value "q" isn't used: the SQL has no :q outside a string literal (line 1, column 35)`,
    );
    expect(paramError(() => bindParameters('select 1 -- :q', { q: 1 })).message).toMatch(
      /outside a line comment \(line 1, column 13\)$/,
    );
  });

  it('says when an unused name follows a word character in code', () => {
    // ASE reads U+00A0 as part of a word too (LIVE), so this isn't a placeholder.
    expect(paramError(() => bindParameters('where id =\u00a0:id', { id: 1 })).message).toBe(
      `the value "id" isn't used: the :id at line 1, column 12 isn't a placeholder, as it follows U+00A0, which ASE reads as part of a word`,
    );
    expect(paramError(() => bindParameters('select a::id', { id: 1 })).message).toBe(
      `the value "id" isn't used: the :id at line 1, column 10 isn't a placeholder, as it follows another :`,
    );
  });

  it('points at the name itself, not a longer name it starts', () => {
    expect(paramError(() => bindParameters(`select ':qq', '%:q%'`, { q: 1 })).message).toBe(
      `the value "q" isn't used: the SQL has no :q outside a string literal (line 1, column 17)`,
    );
    expect(paramError(() => bindParameters(`select ':qq'`, { q: 1 })).message).toBe(
      `the value "q" isn't used: the SQL has no :q`,
    );
  });

  it('says when a key can never be a placeholder name', () => {
    expect(paramError(() => bindParameters('select 1', { 'a-b': 1 })).message).toBe(
      `the value "a-b" isn't used: the SQL has no :a-b, and it can't (a placeholder name is a letter or _, then letters, digits and _)`,
    );
  });

  it('reports a misspelt name both ways in one message', () => {
    expect(paramError(() => bindParameters('select :name', { nmae: 1 })).message).toBe(
      `no value for :name (line 1, column 8); the value "nmae" isn't used: the SQL has no :nmae`,
    );
  });

  it('rejects ? with named parameters', () => {
    expect(paramError(() => bindParameters('select :a, ?', { a: 1 })).message).toBe(
      'the SQL has a ? placeholder (line 1, column 12) but the parameters are named: write :name, or pass the values as an array',
    );
  });

  it('says when a literal or comment is never closed', () => {
    expect(paramError(() => bindParameters('select :a /* :b', {})).message).toBe(
      'no value for :a (line 1, column 8); a block comment starting at line 1, column 11 is never closed',
    );
  });

  it(`allows ${MAX_PARAMETERS} names, and no more`, () => {
    const values = Object.fromEntries(
      Array.from({ length: MAX_PARAMETERS + 1 }, (_, k) => [`n${k}`, k]),
    );
    expect(paramError(() => bindParameters('select 1', values)).message).toMatch(
      /^65536 parameters is too many/,
    );
  });
});

describe('bindParameters argument checks', () => {
  it('takes a plain object from another realm', () => {
    const params = runInNewContext('({ a: 1 })') as Record<string, unknown>;
    expect(Object.getPrototypeOf(params)).not.toBe(Object.prototype);
    expect(rewrite('select :a', params)).toBe('select @p1');
  });

  it('takes only an array or a plain object as params', () => {
    for (const params of [new Map([['a', 1]]), new Date(0), 'abc', 1, null, new Uint8Array(1)]) {
      expect(() => bindParameters('select 1', params as unknown as Params)).toThrow(TypeError);
    }
  });
});

describe('parameter names next to variables of the SQL', () => {
  it('moves to another prefix when the SQL has a variable by a parameter name', () => {
    expect(rewrite('declare @p1 int select @p1 = ?', [1])).toBe(
      'declare @p1 int select @p1 = @p_1',
    );
    expect(rewrite('declare @P2 int select @P2 = ? + ?', [1, 2])).toBe(
      'declare @P2 int select @P2 = @p_1 + @p_2',
    );
    expect(rewrite('select @p1, @p_2, :a, :b', { a: 1, b: 2 })).toBe(
      'select @p1, @p_2, @p__1, @p__2',
    );
  });

  it('keeps @p1... when the variables are other names', () => {
    expect(rewrite('select @p2, @@p1, @p01, @p1x, @px, ?', [1])).toBe(
      'select @p2, @@p1, @p01, @p1x, @px, @p1',
    );
    expect(rewrite(`select '@p1', ? -- @p1`, [1])).toBe(`select '@p1', @p1 -- @p1`);
  });

  it('picks the first prefix none of whose names is taken', () => {
    expect(parameterPrefix(new Set(), 3)).toBe('p');
    expect(parameterPrefix(new Set(['@p4']), 3)).toBe('p');
    expect(parameterPrefix(new Set(['@p3']), 3)).toBe('p_');
    expect(parameterPrefix(new Set(['@p3', '@p_1', '@p__9']), 3)).toBe('p__');
  });
});

describe('position', () => {
  it('gives line and column from 1', () => {
    expect(position('abc', 0)).toBe('line 1, column 1');
    expect(position('ab\ncd\nef', 4)).toBe('line 2, column 2');
    expect(position('ab\ncd\nef', 6)).toBe('line 3, column 1');
    expect(position('ab\n', 2)).toBe('line 1, column 3');
  });
});

// ---------------------------------------------------------------- properties

/** A piece of generated SQL, and whether it is a placeholder. */
interface Fragment {
  readonly text: string;
  readonly placeholder?: string; // the name, '' for ?
}

const chars = (alphabet: string, maxLength = 8) =>
  fc.array(fc.constantFrom(...alphabet), { maxLength }).map((list) => list.join(''));

// Code with no quote, bracket, comment start, placeholder or variable in it.
// -, / and * only stand alone, spaced, so they can't meet a neighbour.
const code: fc.Arbitrary<Fragment> = fc
  .array(
    fc.oneof(
      chars('abcxyzN019 \t\n=,()+.<>%_#$é名', 6),
      fc.constantFrom(' - ', ' / ', ' * ', ' select ', ' from t where '),
    ),
    { minLength: 1, maxLength: 3 },
  )
  .map((parts) => ({ text: parts.join('') }));

// Text that is anything but its own closing quote: placeholders, comment
// starts, other quotes and backslashes included.
const inner = `?:-/*'"[]\\ \n\rab@p1é`;
const quoted = (open: string, close: string, kind: string) =>
  chars(inner, 12).map((body) => ({
    text: `${open}${body.replaceAll(close, close + close)}${close}`,
    kind,
  }));
const lineComment = chars(inner.replace('\n', ''), 12).map((body) => ({ text: `--${body}\n` }));
const commentText = chars(`?:-'"[]\\ \nab@p1`, 6);
const blockComment: fc.Arbitrary<Fragment> = fc
  .letrec<{ block: string }>((tie) => ({
    block: fc
      .array(fc.oneof({ depthSize: 'small' }, commentText, tie('block')), { maxLength: 3 })
      .map((parts) => `/*${parts.join('')}*/`),
  }))
  .block.map((text) => ({ text }));

const notCode: fc.Arbitrary<Fragment> = fc.oneof(
  quoted("'", "'", 'string'),
  quoted('"', '"', 'quoted'),
  quoted('[', ']', 'bracketed'),
  lineComment,
  blockComment,
);

const NAMES = ['a', 'b', 'x1', '_y', 'é', '名前'];
// Spaced, so no neighbour runs into a placeholder or its replacement.
const positional: fc.Arbitrary<Fragment> = fc.constant({ text: ' ? ', placeholder: '' });
const named: fc.Arbitrary<Fragment> = fc
  .constantFrom(...NAMES)
  .map((name) => ({ text: ` :${name} `, placeholder: name }));

const sqlOf = (placeholder: fc.Arbitrary<Fragment>) =>
  fc.array(fc.oneof(code, notCode, placeholder), { maxLength: 12 });

const join = (fragments: readonly Fragment[]) => fragments.map((f) => f.text).join('');

describe('bindParameters properties', () => {
  it('replaces exactly the ? placeholders, in order, and changes nothing else', () => {
    fc.assert(
      fc.property(sqlOf(positional), (fragments) => {
        let k = 0;
        const expected = fragments
          .map((f) => (f.placeholder === undefined ? f.text : ` @p${++k} `))
          .join('');
        const values = Array.from({ length: k }, (_, i) => `v${i}`);
        const bound = bindParameters(join(fragments), values);
        expect(bound.sql).toBe(expected);
        expect(bound.params).toEqual(
          values.map((value, i) => ({ name: `@p${i + 1}`, key: i, value })),
        );
      }),
      { numRuns: 2000 },
    );
  });

  it('replaces exactly the :name placeholders, numbered by first appearance', () => {
    fc.assert(
      fc.property(sqlOf(named), (fragments) => {
        const numbers = new Map<string, number>();
        const expected = fragments
          .map((f) => {
            if (f.placeholder === undefined) return f.text;
            if (!numbers.has(f.placeholder)) numbers.set(f.placeholder, numbers.size + 1);
            return ` @p${numbers.get(f.placeholder)} `;
          })
          .join('');
        const values = Object.fromEntries([...numbers.keys()].map((name) => [name, `v:${name}`]));
        const bound = bindParameters(join(fragments), values);
        expect(bound.sql).toBe(expected);
        expect(bound.params).toEqual(
          [...numbers].map(([name, n]) => ({ name: `@p${n}`, key: name, value: `v:${name}` })),
        );
      }),
      { numRuns: 2000 },
    );
  });

  it('is the identity on SQL whose placeholders all sit in literals and comments', () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(code, notCode), { maxLength: 12 }), (fragments) => {
        const sql = join(fragments);
        expect(bindParameters(sql, [])).toEqual({ sql, params: [] });
        expect(bindParameters(sql, {})).toEqual({ sql, params: [] });
      }),
    );
  });

  it('leaves nothing to rewrite in its own output', () => {
    fc.assert(
      fc.property(sqlOf(positional), (fragments) => {
        const sql = join(fragments);
        const values = scanSql(sql).positional.map(() => 0);
        const once = bindParameters(sql, values).sql;
        expect(bindParameters(once, []).sql).toBe(once);
      }),
    );
  });
});

describe('scanSql and bindParameters on arbitrary text', () => {
  const text = fc.string({
    unit: fc.constantFrom(...`'"[]-/*?:@#$ \n\r\\ap1é`.split(''), 'select ', '名', '\u{1F600}'),
    maxLength: 40,
  });

  it('finds ordered, disjoint spans and placeholders inside the text', () => {
    fc.assert(
      fc.property(text, (sql) => {
        const scan = scanSql(sql);
        const spans = [
          ...scan.skipped,
          ...scan.positional.map((p) => ({ ...p, kind: '?' })),
          ...scan.named.map((p) => ({ ...p, kind: ':' })),
        ].sort((a, b) => a.start - b.start);
        let end = 0;
        for (const span of spans) {
          expect(span.start).toBeGreaterThanOrEqual(end);
          expect(span.end).toBeGreaterThan(span.start);
          expect(span.end).toBeLessThanOrEqual(sql.length);
          end = span.end;
        }
        for (const p of scan.positional) expect(sql[p.start]).toBe('?');
        for (const p of scan.named) expect(sql.slice(p.start, p.end)).toBe(`:${p.name}`);
      }),
      { numRuns: 5000 },
    );
  });

  it('keeps every literal and comment as it is, and every variable of the SQL apart from the parameters', () => {
    const skippedTexts = (sql: string) =>
      scanSql(sql).skipped.map((s) => [s.kind, sql.slice(s.start, s.end), s.closed]);
    fc.assert(
      fc.property(text, fc.boolean(), (sql, useNames) => {
        // Named parameters take no ?, and an array no :name.
        const input = useNames ? sql.replaceAll('?', '') : sql.replaceAll(':', '');
        const scan = scanSql(input);
        const bound = bindParameters(
          input,
          useNames
            ? Object.fromEntries(scan.named.map((p) => [p.name, 0]))
            : scan.positional.map(() => 0),
        );
        expect(skippedTexts(bound.sql)).toEqual(skippedTexts(input));
        const after = scanSql(bound.sql);
        expect(after.positional).toEqual([]);
        if (useNames) expect(after.named).toEqual([]);
        // The parameters are variables of the output, and the input's
        // variables are still there, none of them a parameter.
        const names = bound.params.map((p) => p.name.toLowerCase());
        for (const name of names) expect(after.variables.has(name)).toBe(true);
        for (const variable of scan.variables) {
          expect(names).not.toContain(variable);
          expect(after.variables.has(variable)).toBe(true);
        }
      }),
      { numRuns: 5000 },
    );
  });
});
