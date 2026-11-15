// A procedure call's parameters (docs/protocol/03 §3.2-3.3): binding the
// values given to callProcedure(), and keying the output parameters the
// server returns as the values were given.

import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { AseError } from '../../../src/errors.ts';
import { bindProcedureParams, outputParams } from '../../../src/session/procedure.ts';
import { sql } from '../../../src/sql/statement.ts';

function epram(fn: () => unknown, message: RegExp): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(AseError);
  expect(thrown).toMatchObject({ code: 'EPARAM', message: expect.stringMatching(message) });
}

describe('bindProcedureParams', () => {
  it('an array: positional parameters, keyed and labelled by index', () => {
    const out = sql.Output(sql.VarChar(20));
    expect(bindProcedureParams([5, out, null])).toEqual([
      { name: '', key: '0', label: '[0]', value: 5, output: false },
      { name: '', key: '1', label: '[1]', value: out, output: true },
      { name: '', key: '2', label: '[2]', value: null, output: false },
    ]);
    expect(bindProcedureParams([])).toEqual([]);
    expect(bindProcedureParams(undefined)).toEqual([]);
  });

  it('an object: named parameters, @ put before a key without one, in key order', () => {
    const bound = bindProcedureParams({
      a: 1,
      '@B': 'x',
      total: { type: sql.Int, value: null, output: true },
    });
    expect(bound.map((p) => [p.name, p.key, p.label, p.output])).toEqual([
      ['@a', 'a', '@a', false],
      ['@B', '@B', '@B', false],
      ['@total', 'total', '@total', true],
    ]);
    // Of another realm, or with no prototype.
    const foreign = runInNewContext('({ a: 1 })') as Record<string, unknown>;
    expect(bindProcedureParams(foreign).map((p) => p.name)).toEqual(['@a']);
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { b: 2 });
    expect(bindProcedureParams(bare).map((p) => p.name)).toEqual(['@b']);
  });

  it('leaves out a named value that is undefined, for its default; an array sends NULL for it, and for a hole', () => {
    const bound = bindProcedureParams({ a: 1, b: undefined, c: null });
    expect(bound.map((p) => [p.name, p.value])).toEqual([
      ['@a', 1],
      ['@c', null],
    ]);
    // biome-ignore lint/suspicious/noSparseArray: the hole is the point
    const positional = bindProcedureParams([, 2, undefined]);
    expect(positional.map((p) => [p.key, p.value])).toEqual([
      ['0', undefined],
      ['1', 2],
      ['2', undefined],
    ]);
    // Each value is read once.
    let reads = 0;
    const getter = Object.defineProperty({}, 'x', {
      enumerable: true,
      get: () => {
        reads += 1;
        return 5;
      },
    });
    expect(bindProcedureParams(getter).map((p) => p.value)).toEqual([5]);
    expect(reads).toBe(1);
  });

  it('takes each value as it is now: a Buffer or Date changed later is sent as it was', () => {
    const buffer = Buffer.from('abc');
    const date = new Date(0);
    const [b, d] = bindProcedureParams([buffer, { type: sql.DateTime, value: date }]);
    buffer[0] = 0x7a;
    date.setTime(1000);
    expect(b?.value).toEqual(new Uint8Array(Buffer.from('abc')));
    expect(d?.value).toMatchObject({ value: new Date(0) });
  });

  it('refuses an empty name, and two keys naming one parameter', () => {
    epram(() => bindProcedureParams({ '': 1 }), /needs a name, not ""/);
    epram(() => bindProcedureParams({ '@': 1 }), /needs a name, not "@"/);
    epram(() => bindProcedureParams({ a: 1, '@a': 2 }), /"a" and "@a" both name .* @a/);
  });

  it('refuses more than 65 535 parameters', () => {
    epram(() => bindProcedureParams(new Array(65_536).fill(1)), /65536 parameters is too many/);
    expect(bindProcedureParams(new Array(65_535).fill(1))).toHaveLength(65_535);
  });

  it('refuses params of no kind with a TypeError', () => {
    for (const params of ['a', 1, new Map(), new Date(), sql`select ${1}`.sql]) {
      expect(() => bindProcedureParams(params as never)).toThrow(TypeError);
    }
  });
});

describe('outputParams', () => {
  it('named: by the name the call sent, whatever order they come back in', () => {
    const params = bindProcedureParams({
      a: 5,
      D: sql.Output(sql.VarChar),
      '@c': sql.Output(sql.Int, 3),
      b: sql.Output(sql.VarChar),
    });
    // The server returns them in the procedure's order (LIVE).
    const outputs = [
      { name: '@b', value: 'out5' },
      { name: '@c', value: 4 },
      { name: '@D', value: 'x' },
    ];
    expect(outputParams(params, outputs)).toEqual({ b: 'out5', '@c': 4, D: 'x' });
  });

  it('named: a name echoed in another case still finds its key; one never sent keys itself', () => {
    const params = bindProcedureParams({ total: sql.Output(sql.Int) });
    expect(
      outputParams(params, [
        { name: '@TOTAL', value: 1 },
        { name: '@other', value: 2 },
      ]),
    ).toEqual({ total: 1, other: 2 });
  });

  it('positional: in the order of the outputs given, by their index', () => {
    const params = bindProcedureParams([5, sql.Output(sql.VarChar), 7, sql.Output(sql.Int)]);
    const outputs = [
      { name: '', value: 'out5' },
      { name: '', value: 8 },
    ];
    expect(outputParams(params, outputs)).toEqual({ 1: 'out5', 3: 8 });
    // The procedure stopped before returning them.
    expect(outputParams(params, [])).toEqual({});
  });

  it('a key named __proto__ is a property, not the prototype', () => {
    const params = bindProcedureParams(
      JSON.parse('{"__proto__": {"type": "int", "output": true}}'),
    );
    const result = outputParams(params, [{ name: '@__proto__', value: 1 }]);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.keys(result)).toEqual(['__proto__']);
    expect(Object.getOwnPropertyDescriptor(result, '__proto__')?.value).toBe(1);
  });
});
