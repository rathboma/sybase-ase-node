// The DYNAMIC request encoders and the ACK decoder against what jConnect
// and jTDS sent and ASE answered: every PREPARE, EXEC and DEALLOC in the
// captures, byte for byte in both byte orders, and the guarantee that no
// PREPARE leaves without its `create proc` prefix (docs/protocol/03 §4).

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import * as dynamicModule from '../../../src/protocol/requests/dynamic.ts';
import {
  checkStatementId,
  DynamicOperation,
  DynamicStatus,
  encodeDynamicDealloc,
  encodeDynamicExec,
  encodeDynamicPrepare,
  encodeExecFormat,
  prepareText,
} from '../../../src/protocol/requests/dynamic.ts';
import type { DynamicToken } from '../../../src/protocol/tokens/dynamic.ts';
import { TokenCode } from '../../../src/protocol/tokens/index.ts';
import { listCaptures, loadCapture } from '../../helpers/captures.ts';
import { splitDynamicRequest, valueSlices } from '../../helpers/params.ts';
import { parseTokens } from '../../helpers/tokens.ts';

const captures = listCaptures().map((file) => loadCapture(file));

/** Every DYNAMIC request in the captures, taken apart. */
const requests = captures.flatMap((capture) =>
  capture.messages.c2s.flatMap((message, index) => {
    const parts = splitDynamicRequest(message.payload, capture.byteOrder);
    return parts === undefined
      ? []
      : [{ file: capture.file, order: capture.byteOrder, index, payload: message.payload, parts }];
  }),
);

const ofOperation = (operation: number) => requests.filter((r) => r.parts.operation === operation);
const PREFIX = /^create proc (\w+) as /;
const latin1 = (text: string) => Buffer.from(text, 'latin1');

describe('encodeDynamicPrepare', () => {
  const prepares = ofOperation(DynamicOperation.PREPARE);

  it('has PREPAREs from jConnect (big-endian) and jTDS to compare with', () => {
    const clients = new Set(prepares.map((r) => r.file.split(/[\\/]/).at(-2)));
    expect(clients).toEqual(new Set(['jconnect', 'jtds']));
  });

  it('rebuilds every PREPARE in the captures from its id and SQL', () => {
    for (const { order, payload, parts } of prepares) {
      const text = parts.statement.toString('latin1');
      const [prefix, id] = PREFIX.exec(text) ?? [];
      expect(id).toBe(parts.id);
      const sql = latin1(text.slice((prefix as string).length));
      expect(encodeDynamicPrepare(parts.id, sql, order)).toEqual(payload);
    }
  });

  it('DYNAMIC2 when wide: 0x62, u32 lengths, in either byte order; the server can read it back', () => {
    const sql = latin1('select 1 where 1 = ?');
    for (const order of ['le', 'be'] as const) {
      const bytes = encodeDynamicPrepare('s1', sql, order, true);
      expect(bytes[0]).toBe(TokenCode.DYNAMIC2);
      const parts = splitDynamicRequest(bytes, order);
      expect(parts).toMatchObject({
        wide: true,
        operation: DynamicOperation.PREPARE,
        status: 0,
        id: 's1',
      });
      expect(parts?.statement.toString()).toBe('create proc s1 as select 1 where 1 = ?');
      const [token] = parseTokens(bytes, order) as [DynamicToken];
      expect(token).toEqual({
        type: 'DYNAMIC2',
        operation: DynamicOperation.PREPARE,
        status: 0,
        id: 's1',
        statement: 'create proc s1 as select 1 where 1 = ?',
      });
    }
  });

  it('never sends a statement without its create proc prefix, whatever the SQL', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,40}$/),
        fc.uint8Array({ maxLength: 300 }),
        fc.boolean(),
        (id, sql, wide) => {
          const parts = splitDynamicRequest(encodeDynamicPrepare(id, sql, 'le', wide), 'le');
          const prefix = latin1(`create proc ${id} as `);
          expect(parts?.statement.subarray(0, prefix.length)).toEqual(prefix);
          expect(parts?.statement.subarray(prefix.length)).toEqual(Buffer.from(sql));
        },
      ),
    );
  });

  it('exports no way to build a PREPARE but the one that adds the prefix', () => {
    // Every export that makes bytes, and what each makes from SQL-looking input.
    const sql = latin1('select 1');
    const made = [
      encodeDynamicPrepare('a', sql),
      encodeDynamicExec('a', [], {
        byteOrder: 'le',
        encodeText: latin1,
        allowWide: true,
        wide: false,
      }),
      encodeDynamicDealloc('a'),
    ];
    for (const bytes of made) {
      const parts = splitDynamicRequest(bytes, 'le');
      if (parts?.operation === DynamicOperation.PREPARE) {
        expect(parts.statement.toString()).toMatch(PREFIX);
      } else {
        expect(parts?.statement.length).toBe(0);
      }
    }
    expect(Object.keys(dynamicModule).sort()).toEqual([
      'DYNAMIC_MAX_ID',
      'DynamicOperation',
      'DynamicStatus',
      'checkStatementId',
      'encodeDynamicDealloc',
      'encodeDynamicExec',
      'encodeDynamicPrepare',
      'encodeExecFormat',
      'prepareText',
    ]);
    expect(prepareText('a', sql).toString()).toBe('create proc a as select 1');
  });

  it('refuses an id that would change what the prefix says', () => {
    for (const id of ['', '1a', 'a b', 'a as select 1 --', 'a;', 'é', 'a'.repeat(256), '#t']) {
      expect(() => checkStatementId(id), id).toThrow(expect.objectContaining({ code: 'EPARAM' }));
      expect(() => encodeDynamicPrepare(id, latin1('select 1'))).toThrow();
    }
    expect(() => checkStatementId('a'.repeat(255))).not.toThrow();
  });

  it("refuses a statement DYNAMIC's u16 length can't carry; DYNAMIC2 carries it", () => {
    const sql = Buffer.alloc(70_000, 0x20);
    expect(() => encodeDynamicPrepare('s1', sql, 'le', false)).toThrow(
      expect.objectContaining({ code: 'EPARAM' }),
    );
    expect(encodeDynamicPrepare('s1', sql, 'le', true).length).toBe(5 + 3 + 2 + 4 + 18 + 70_000);
  });
});

describe('encodeDynamicExec', () => {
  const executes = ofOperation(DynamicOperation.EXEC);

  it('has EXECs from jConnect and jTDS, with the format and with it left out', () => {
    expect(new Set(executes.map((r) => r.file.split(/[\\/]/).at(-2)))).toEqual(
      new Set(['jconnect', 'jtds']),
    );
    expect(executes.some((r) => r.parts.status & DynamicStatus.SUPPRESS_PARAMFMT)).toBe(true);
  });

  it('rebuilds every EXEC in the captures from its id, format and values', () => {
    // A suppressed format is the one the statement's previous execution sent.
    const lastFormat = new Map<string, Buffer>();
    for (const { file, order, payload, parts } of executes) {
      const suppress = (parts.status & DynamicStatus.SUPPRESS_PARAMFMT) !== 0;
      const formatBytes = suppress ? lastFormat.get(`${file} ${parts.id}`) : parts.formatBytes;
      expect(formatBytes, `${file}: a suppressed format with no execution before`).toBeDefined();
      const [format] = parseTokens(formatBytes as Buffer, order);
      const formats =
        format?.type === 'PARAMFMT' || format?.type === 'PARAMFMT2' ? format.params : [];
      const data = valueSlices({ formats, valuesBytes: parts.valuesBytes } as never, order);
      const params = formats.map((f, k) => ({ format: f, data: data[k] as Buffer }));
      const options = { byteOrder: order, encodeText: latin1, allowWide: true, wide: false };
      expect(encodeExecFormat(params, options)).toEqual(formatBytes);
      expect(encodeDynamicExec(parts.id, params, { ...options, suppressFormat: suppress })).toEqual(
        payload,
      );
      lastFormat.set(`${file} ${parts.id}`, formatBytes as Buffer);
    }
  });

  it('without parameters: the DYNAMIC token alone, no HASARGS, and nothing to suppress', () => {
    const options = { byteOrder: 'le' as const, encodeText: latin1, allowWide: true, wide: false };
    const bytes = encodeDynamicExec('s1', [], { ...options, suppressFormat: true });
    expect(splitDynamicRequest(bytes, 'le')).toMatchObject({
      wide: false,
      operation: DynamicOperation.EXEC,
      status: 0,
      id: 's1',
      formatBytes: Buffer.alloc(0),
      valuesBytes: Buffer.alloc(0),
    });
    // e7, length 7: type, status, id length, "s1", StmtLen 0 (03 §4.1).
    expect(bytes.toString('hex')).toBe('e707000200027331' + '0000');
  });
});

describe('encodeDynamicDealloc', () => {
  it('matches every DEALLOC in the captures', () => {
    const deallocs = ofOperation(DynamicOperation.DEALLOC);
    expect(deallocs.length).toBeGreaterThan(0);
    for (const { order, payload, parts } of deallocs) {
      expect(encodeDynamicDealloc(parts.id, order)).toEqual(payload);
    }
  });

  it('DYNAMIC2 when wide', () => {
    expect(encodeDynamicDealloc('s1', 'le', true).toString('hex')).toBe(
      '62' + '09000000' + '04' + '00' + '02' + '7331' + '00000000',
    );
  });
});

describe('the DYNAMIC ACK', () => {
  it('decodes every acknowledgement in the captures: type 0x20, the id, no statement', () => {
    let acks = 0;
    for (const capture of captures) {
      for (const message of capture.messages.s2c) {
        if (message.payload[0] !== TokenCode.DYNAMIC) continue;
        const [token] = parseTokens(message.payload, capture.byteOrder) as [DynamicToken];
        expect(token).toMatchObject({
          type: 'DYNAMIC',
          operation: DynamicOperation.ACK,
          statement: '',
        });
        expect(token.id).toMatch(/^(dyn|jtds)\d+$/);
        acks += 1;
      }
    }
    expect(acks).toBeGreaterThan(5);
  });
});
