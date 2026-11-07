// Resolving the type options (src/types/type-options.ts, D33): defaults,
// overriding a base choice by choice, and refusing what isn't a choice.
// values.test.ts checks what each choice decodes to.

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TYPE_MAPPING,
  resolveTypeMapping,
  type TypeMapping,
} from '../../../src/types/type-options.ts';

describe('resolveTypeMapping', () => {
  it('defaults to exact values and date strings (D29)', () => {
    expect(resolveTypeMapping(undefined)).toEqual({
      bigint: 'bigint',
      decimal: 'string',
      dateTime: 'string',
      timeZone: 'utc',
    });
    expect(Object.isFrozen(DEFAULT_TYPE_MAPPING)).toBe(true);
  });

  it('gives the base back when nothing is chosen', () => {
    const base: TypeMapping = resolveTypeMapping({ dateTime: 'date' });
    expect(resolveTypeMapping(undefined, base)).toBe(base);
    expect(resolveTypeMapping({}, base)).toBe(base);
    expect(resolveTypeMapping({ bigint: undefined }, base)).toBe(base);
  });

  it('overrides the base choice by choice', () => {
    const base = resolveTypeMapping({ bigint: 'number', dateTime: 'date', timeZone: 'local' });
    const mapping = resolveTypeMapping({ bigint: 'string', decimal: 'number' }, base);
    expect(mapping).toEqual({
      bigint: 'string',
      decimal: 'number',
      dateTime: 'date',
      timeZone: 'local',
    });
    expect(Object.isFrozen(mapping)).toBe(true);
  });

  it('refuses keys that are no option, such as a misspelt one', () => {
    for (const options of [{ datetime: 'date' }, { dateTime: 'date', timezone: 'local' }]) {
      expect(() => resolveTypeMapping(options as never)).toThrow(TypeError);
    }
    expect(() => resolveTypeMapping({ float4: 'display' } as never)).toThrow(
      /types has no option float4: it takes bigint, decimal, dateTime, timeZone/,
    );
    expect(() => resolveTypeMapping({ toString: 'x' } as never)).toThrow(/no option toString/);
  });

  it.each([
    [null, TypeError, /types must be an object/],
    ['date', TypeError, /types must be an object/],
    [
      { bigint: 'auto' },
      RangeError,
      /types.bigint must be one of bigint, string, number, not auto/,
    ],
    [{ decimal: 'bigint' }, RangeError, /types.decimal must be one of string, number/],
    [{ dateTime: 'Date' }, RangeError, /types.dateTime must be one of string, date, not Date/],
    [{ timeZone: 'UTC' }, RangeError, /types.timeZone must be one of utc, local, not UTC/],
  ])('refuses %j', (options, type, message) => {
    expect(() => resolveTypeMapping(options as never)).toThrow(type);
    expect(() => resolveTypeMapping(options as never)).toThrow(message);
  });
});
