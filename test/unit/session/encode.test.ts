// The session's side of parameter encoding (src/session/encode.ts): it
// refuses a format the server can't read, as the server didn't grant the
// request capability for it (02 §6).

import { describe, expect, it } from 'vitest';
import { RequestCapability } from '../../../src/protocol/capabilities.ts';
import { charsetResolver, SessionCharsets } from '../../../src/session/charsets.ts';
import { RequestEncoder } from '../../../src/session/encode.ts';
import { encodeParamRows } from '../../../src/types/param-batch.ts';
import { DEFAULT_TYPE_MAPPING } from '../../../src/types/type-options.ts';

function encoder(granted: ReadonlySet<number>): RequestEncoder {
  const charsets = new SessionCharsets(charsetResolver(undefined), 'utf8', () => {});
  return new RequestEncoder(
    { byteOrder: 'le', types: DEFAULT_TYPE_MAPPING },
    charsets,
    () => granted,
  );
}

describe('RequestEncoder parameters', () => {
  it('refuses a type the server did not grant, naming the parameter', () => {
    expect(() =>
      encoder(new Set()).params([{ name: '@big', value: 2 ** 40 }], DEFAULT_TYPE_MAPPING),
    ).toThrow(
      expect.objectContaining({
        code: 'EPARAM',
        message:
          "parameter @big: it would be sent as INTN(8), which the server can't take: it didn't grant request capability 51 (DATA_INT8). Give the parameter a type the server has",
      }),
    );
  });

  it('sends it once granted', () => {
    const granted = new Set([RequestCapability.DATA_INT8]);
    expect(
      encoder(granted).params([{ name: '@big', value: 2 ** 40 }], DEFAULT_TYPE_MAPPING),
    ).toHaveLength(1);
  });

  it('checks the formats of a batch as well, naming the row', () => {
    const context = encoder(new Set()).paramContext(DEFAULT_TYPE_MAPPING);
    const rows = [[{ name: '@n', value: 1 }], [{ name: '@n', value: 2 ** 40 }]];
    expect(() => encodeParamRows(rows, context)).toThrow(
      /^row 0, parameter @n: it would be sent as INTN\(8\).*capability 51 \(DATA_INT8\)/,
    );
  });
});
