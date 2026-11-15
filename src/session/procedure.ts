// The parameters of a procedure call (docs/protocol/03 §3.2-3.3): the
// values given to `callProcedure()` as named or positional parameters,
// and the output parameters the server returns as `outputParams`, keyed
// as the values were given.

import { AseError } from '../errors.ts';
import { MAX_PARAMETERS } from '../protocol/tokens/paramfmt.ts';
import { type ParamInput, snapshotParam } from '../types/param-encoder.ts';
import { isTypedParam } from '../types/param-types.ts';
import type { OutputParam } from './response.ts';

/**
 * The parameters of a procedure call: an array for positional ones, in the
 * procedure's order, or an object for named ones, by name (`@` optional).
 */
export type ProcedureParams = readonly unknown[] | Readonly<Record<string, unknown>>;

/** A parameter to send: `@name`, or empty for a positional one. */
export interface ProcedureParam extends ParamInput {
  /** What `outputParams` keys its value by: the object's key, or the array index. */
  readonly key: string;
  /** Flagged as an output (`sql.Output()`, `{ ..., output: true }`). */
  readonly output: boolean;
}

/**
 * The parameters of a call, each value as it is now ({@link
 * snapshotParam}): the request encodes them when its turn comes. An array
 * gives positional parameters, labelled `[0]`, `[1]`... in errors, a hole
 * or `undefined` being NULL; a plain object (of any realm) named ones, `@`
 * put before each key that lacks it (ASE takes no name without one: error
 * 201, LIVE), and a key whose value is `undefined` left out, so the
 * procedure's default applies (`{ a, b: options.b }`). Throws `TypeError`
 * for anything else, and `EPARAM` for more than 65 535 parameters, an
 * empty name, or two keys naming the same parameter (`a` and `@a`).
 */
export function bindProcedureParams(params: ProcedureParams | undefined): ProcedureParam[] {
  if (params === undefined) return [];
  if (Array.isArray(params)) {
    checkCount(params.length);
    // Array.from reads a hole as undefined, where map would keep it a hole.
    return Array.from(params, (value, index) => param('', String(index), `[${index}]`, value));
  }
  if (isPlainObject(params)) {
    const values = params as Readonly<Record<string, unknown>>;
    // Each value read once: a getter isn't asked twice.
    const entries = Object.keys(values).flatMap((key) => {
      const value = values[key];
      return value === undefined ? [] : [[key, value] as const];
    });
    checkCount(entries.length);
    const seen = new Map<string, string>();
    return entries.map(([key, value]) => {
      const name = key.startsWith('@') ? key : `@${key}`;
      if (name === '@') {
        throw new AseError('EPARAM', `a named parameter needs a name, not ${JSON.stringify(key)}`);
      }
      const other = seen.get(name);
      if (other !== undefined) {
        throw new AseError(
          'EPARAM',
          `the keys ${JSON.stringify(other)} and ${JSON.stringify(key)} both name the parameter ${name}`,
        );
      }
      seen.set(name, key);
      return param(name, key, name, value);
    });
  }
  throw new TypeError(
    'params must be an array (positional parameters) or a plain object (named parameters)',
  );
}

function param(name: string, key: string, label: string, value: unknown): ProcedureParam {
  const output = isTypedParam(value) && value.output === true;
  return { name, key, label, value: snapshotParam(value), output };
}

function checkCount(count: number): void {
  if (count > MAX_PARAMETERS) {
    throw new AseError(
      'EPARAM',
      `${count} parameters is too many: a procedure call carries at most ${MAX_PARAMETERS}`,
    );
  }
}

/** An object literal or `Object.create(null)`, from this realm or another (`vm`, an iframe). */
function isPlainObject(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

/**
 * The output parameters the server returned, keyed as the call gave them
 * (03 §3.3, LIVE). The server returns only those flagged as output, in
 * the procedure's declaration order: named ones with the name the call
 * sent (matched exactly, else ignoring case), positional ones with an
 * empty name, in the call's order, which is the declaration's. A name the
 * call didn't send is keyed by itself without its `@`.
 */
export function outputParams(
  params: readonly ProcedureParam[],
  outputs: readonly OutputParam[],
): Record<string, unknown> {
  const flagged = params.filter((p) => p.output);
  const byName = new Map<string, string>();
  const byLowerName = new Map<string, string>();
  for (const { name, key } of flagged) {
    if (name === '') continue;
    byName.set(name, key);
    if (!byLowerName.has(name.toLowerCase())) byLowerName.set(name.toLowerCase(), key);
  }
  const positional = flagged.filter((p) => p.name === '');
  let next = 0;
  const result: Record<string, unknown> = {};
  for (const { name, value } of outputs) {
    let key: string | undefined;
    if (name === '') {
      key = positional[next]?.key;
      next += 1;
    } else {
      key = byName.get(name) ?? byLowerName.get(name.toLowerCase()) ?? name.replace(/^@/, '');
    }
    if (key === undefined) continue;
    // `__proto__` would set the prototype, not a property.
    Object.defineProperty(result, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}
