import { describe, expect, it, vi } from 'vitest';
import {
  AseError,
  isAseError,
  reworded,
  ServerError,
  type ServerMessage,
} from '../../src/errors.ts';

const loginFailed: ServerMessage = {
  number: 4002,
  severity: 14,
  state: 1,
  message: 'Login failed.',
  server: 'DB_TEST',
  line: 1,
  sqlState: 'ZZZZZ',
};

const missingTable: ServerMessage = {
  number: 208,
  severity: 16,
  state: 1,
  message: 'nope_t not found.',
  server: 'DB_TEST',
  procedure: 'p',
  line: 3,
};

/** A second, independent copy of src/errors.ts, as when the ESM and CJS builds are both loaded. */
async function otherCopy(): Promise<typeof import('../../src/errors.ts')> {
  vi.resetModules();
  const copy = await import('../../src/errors.ts');
  expect(copy.AseError).not.toBe(AseError);
  return copy;
}

describe('AseError', () => {
  it('carries a code, a message and a cause', () => {
    const cause = new Error('socket hang up');
    const error = new AseError('ESOCKET', 'connection lost', { cause });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AseError);
    expect(error).not.toBeInstanceOf(ServerError);
    expect(error.name).toBe('AseError');
    expect(error.code).toBe('ESOCKET');
    expect(error.message).toBe('connection lost');
    expect(error.cause).toBe(cause);
    expect(error.stack).toMatch(/^AseError: connection lost\n/);
    expect(String(error)).toBe('AseError: connection lost');
  });

  it('has only its fields as own enumerable properties', () => {
    expect(Object.keys(new AseError('ECLOSED', 'closed'))).toEqual(['code']);
  });
});

describe('ServerError', () => {
  it('takes its fields from the server message', () => {
    const error = new ServerError(missingTable);
    expect(error).toBeInstanceOf(AseError);
    expect(error).toBeInstanceOf(ServerError);
    expect(error.name).toBe('ServerError');
    expect(error.code).toBe('ESERVER');
    expect(error.message).toBe('nope_t not found.');
    expect({ ...error }).toEqual({
      code: 'ESERVER',
      number: 208,
      severity: 16,
      state: 1,
      procedure: 'p',
      line: 3,
      server: 'DB_TEST',
      sqlState: undefined,
      messages: [missingTable],
    });
  });

  it('takes a code and every message of the request', () => {
    const changedDb: ServerMessage = { ...loginFailed, number: 5701, severity: 10 };
    const error = new ServerError(loginFailed, {
      code: 'ELOGIN',
      messages: [changedDb, loginFailed],
    });
    expect(error.code).toBe('ELOGIN');
    expect(error.number).toBe(4002);
    expect(error.procedure).toBeUndefined();
    expect(error.messages).toEqual([changedDb, loginFailed]);
  });
});

describe('isAseError', () => {
  it('is true for our errors only', () => {
    expect(isAseError(new AseError('ETIMEOUT', 'timed out'))).toBe(true);
    expect(isAseError(new ServerError(missingTable))).toBe(true);
    for (const value of [new Error('x'), { code: 'ESERVER' }, 'AseError', null, undefined, 42]) {
      expect(isAseError(value)).toBe(false);
    }
  });
});

describe('across two copies of the package', () => {
  it('isAseError and instanceof accept the other copy’s errors', async () => {
    const other = await otherCopy();
    const ase = new other.AseError('ECANCEL', 'cancelled');
    const server = new other.ServerError(missingTable);

    expect(isAseError(ase)).toBe(true);
    expect(isAseError(server)).toBe(true);
    expect(other.isAseError(new AseError('ECANCEL', 'cancelled'))).toBe(true);

    expect(ase).toBeInstanceOf(AseError);
    expect(ase).not.toBeInstanceOf(ServerError);
    expect(server).toBeInstanceOf(AseError);
    expect(server).toBeInstanceOf(ServerError);
    expect(new ServerError(missingTable)).toBeInstanceOf(other.ServerError);
    expect(new Error('x')).not.toBeInstanceOf(other.AseError);
  });

  it('leaves subclasses defined elsewhere to the prototype chain', () => {
    class RetryableError extends AseError {}
    const retryable = new RetryableError('ETIMEOUT', 'try again');
    expect(retryable).toBeInstanceOf(RetryableError);
    expect(retryable).toBeInstanceOf(AseError);
    expect(isAseError(retryable)).toBe(true);
    expect(new AseError('ETIMEOUT', 'x')).not.toBeInstanceOf(RetryableError);
  });
});

describe('reworded', () => {
  const prefix = (message: string): string => `row 2: ${message}`;

  it('a ServerError: same kind, code and fields, the message changed, the original as cause', () => {
    const partial = { resultSets: [], rowCounts: [], rowsAffected: -1, messages: [] } as never;
    const original = new ServerError(missingTable, {
      code: 'ESERVER',
      messages: [loginFailed, missingTable],
      partial,
      row: 2,
    });
    const error = reworded(original, prefix) as ServerError;
    expect(error).toBeInstanceOf(ServerError);
    expect(error.message).toBe('row 2: nope_t not found.');
    expect(error.cause).toBe(original);
    expect(error.number).toBe(208);
    expect(error.procedure).toBe('p');
    expect(error.messages).toEqual([loginFailed, missingTable]);
    expect(error.partial).toBe(partial);
    expect(error.row).toBe(2);
  });

  it('an AseError keeps its code and partial; a TypeError stays one; others pass as they are', () => {
    const partial = { resultSets: [] } as never;
    const ase = reworded(new AseError('EPARAM', 'bad', { partial }), prefix) as AseError;
    expect(ase).toMatchObject({ code: 'EPARAM', message: 'row 2: bad' });
    expect(ase.partial).toBe(partial);
    const type = reworded(new TypeError('no'), prefix);
    expect(type).toBeInstanceOf(TypeError);
    expect((type as TypeError).message).toBe('row 2: no');
    const other = new RangeError('x');
    expect(reworded(other, prefix)).toBe(other);
  });
});
