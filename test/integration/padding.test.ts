// padFixedLength: nullable char(n) and binary(n) padded to their length,
// as jConnect gives them (02 §3.9, §3.10, §6). LIVE on 16.0 and 15.7.

import { afterEach, expect, it } from 'vitest';
import { type Connection, connect } from '../../src/index.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

describeIntegration('padFixedLength', () => {
  const open: Connection[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((conn) => conn.close()));
  });

  const select = async (padFixedLength: boolean | undefined) => {
    const { host, port, user, password, database } = serverConfig;
    const conn = await connect({ host, port, user, password, database, padFixedLength });
    open.push(conn);
    await conn.query(
      `create table #pad (a char(5) null, b char(5) not null, e char(3) null, n char(3) null,
         bn binary(4) null, bz binary(4) null, bl binary(300) null, vb varbinary(4) null,
         nc nchar(3) null, uc unichar(3) null)`,
    );
    await conn.query(
      "insert #pad values ('ab', 'ab', '', null, 0x0100, 0x00, 0x01, 0x0100, 'x', 'y')",
    );
    const { rows } = await conn.query('select * from #pad');
    return rows[0];
  };

  it('pads nullable char(n) and binary(n) when asked, and nothing else', async () => {
    expect(await select(true)).toEqual({
      a: 'ab   ',
      b: 'ab   ',
      e: '   ',
      n: null,
      bn: Buffer.from('01000000', 'hex'),
      bz: Buffer.alloc(4),
      bl: Buffer.concat([Buffer.of(1), Buffer.alloc(299)]),
      // varbinary isn't fixed-length (ASE strips its trailing zeros too); nchar and
      // unichar stay stripped, as in jConnect.
      vb: Buffer.of(1),
      nc: 'x',
      uc: 'y',
    });
  });

  it('leaves them as the server stores them by default', async () => {
    expect(await select(undefined)).toEqual({
      a: 'ab',
      b: 'ab   ',
      e: ' ',
      n: null,
      bn: Buffer.of(1),
      bz: Buffer.of(0),
      bl: Buffer.of(1),
      vb: Buffer.of(1),
      nc: 'x',
      uc: 'y',
    });
  });
});
