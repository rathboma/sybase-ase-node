// A charset that needs iconv-lite, where it isn't installed (it is a dev
// dependency here, so the loader is mocked): `ECHARSET`, naming the
// package, before anything is sent (D13, D34).

import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { type IconvLite, iconvLiteCodecs } from '../../../src/charset/iconv-lite.ts';
import { connect } from '../../../src/connection.ts';
import { AseError } from '../../../src/errors.ts';
import { PacketType } from '../../../src/protocol/packet.ts';
import { EnvChangeType } from '../../../src/protocol/tokens/envchange.ts';
import { TokenCode } from '../../../src/protocol/tokens/index.ts';
import { LoginStatus } from '../../../src/protocol/tokens/loginack.ts';
import { FakeServer, serverMessage } from '../../helpers/fake-server.ts';
import { doneBytes, envChangeBytes, loginAckBytes } from '../../helpers/tokens.ts';

vi.mock('../../../src/session/iconv-lite.ts', () => ({ loadIconvLite: () => undefined }));

/** A server whose login answer sets the session charset to `charset` (empty: refused, server charset `server`). */
function fakeServer(charset: string, server = 'iso_1'): FakeServer {
  return new FakeServer((message) => {
    if (message.type === PacketType.LOGIN) {
      return {
        packets: serverMessage([
          envChangeBytes('le', EnvChangeType.CHARSET, charset, server),
          loginAckBytes('le', LoginStatus.SUCCEED),
          doneBytes('le'),
        ]),
      };
    }
    if (message.payload[0] === TokenCode.LOGOUT) {
      return { packets: serverMessage([doneBytes('le')]), close: true };
    }
    return { packets: serverMessage([doneBytes('le')]) };
  });
}

async function rejection(promise: Promise<unknown>): Promise<AseError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(AseError);
  return error as AseError;
}

describe('without iconv-lite', () => {
  it('a charset that needs it: ECHARSET naming the package, before anything is sent', async () => {
    const socket = vi.fn(fakeServer('sjis').socket);
    const error = await rejection(
      connect({ host: 'fake', user: 'u', password: 'p', charset: 'sjis', socket }),
    );
    expect(error.code).toBe('ECHARSET');
    expect(error.message).toMatch(/sjis needs the optional package iconv-lite/);
    expect(error.message).toContain('npm install iconv-lite');
    expect(socket).not.toHaveBeenCalled();
  });

  it('a server that falls back to such a charset: ECHARSET, and the connection is closed', async () => {
    const server = fakeServer('', 'eucksc');
    const error = await rejection(
      connect({ host: 'fake', user: 'u', password: 'p', socket: server.socket }),
    );
    expect(error.code).toBe('ECHARSET');
    expect(error.message).toContain('iconv-lite');
    expect(server.stream.destroyed).toBe(true);
  });

  it('the built-in charsets need nothing, the single-byte ones included', async () => {
    for (const charset of ['utf8', 'iso_1', 'ascii_8', 'ascii_7', 'cp850', 'greek8', 'cp1252']) {
      const server = fakeServer(charset);
      const conn = await connect({ host: 'fake', user: 'u', charset, socket: server.socket });
      expect(conn.charset).toBe(charset);
      await conn.close();
    }
  });

  it('the codec option still provides one: iconvLiteCodecs for a bundled app', async () => {
    const iconv = createRequire(import.meta.url)('iconv-lite') as IconvLite;
    const server = fakeServer('sjis');
    const conn = await connect({
      host: 'fake',
      user: 'u',
      charset: 'sjis',
      codec: iconvLiteCodecs(iconv),
      socket: server.socket,
    });
    expect(conn.charset).toBe('sjis');
    await conn.close();
  });
});
