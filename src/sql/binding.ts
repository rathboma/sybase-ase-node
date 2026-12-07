// What binding a call's values to its parameters takes, wherever they are
// bound: the placeholders of `query()`, a prepared statement's, the `sql`
// tag's and a procedure call's.

import { AseError } from '../errors.ts';
import { type ParamInput, snapshotParam } from '../types/param-encoder.ts';
import { isTypedParam } from '../types/param-types.ts';

/** An object literal or `Object.create(null)`, from this realm or another (`vm`, an iframe). */
export function isPlainObject(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

export { checkParamCount } from '../protocol/tokens/paramfmt.ts';

/**
 * Throws `EPARAM` for a value flagged as an output parameter, where the
 * request returns none: `because` says why, and what to do instead.
 */
export function refuseOutput(label: string, value: unknown, because: string): void {
  if (isTypedParam(value) && value.output !== undefined && value.output !== false) {
    throw new AseError(
      'EPARAM',
      `parameter ${label}: output parameters are for callProcedure(); ${because}`,
    );
  }
}

/**
 * A bound value as the encoder takes it, its value copied as it is now
 * ({@link snapshotParam}): the request is encoded only when its turn
 * comes, after the caller may have changed the original.
 */
export function paramInput(name: string, label: string, value: unknown): ParamInput {
  return { name, value: snapshotParam(value), label };
}
