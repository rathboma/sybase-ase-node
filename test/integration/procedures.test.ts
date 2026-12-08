// conn.callProcedure() against the live server (docs/protocol/03 §3): input,
// output and in/out parameters, named and positional, the return status,
// result sets (sp_who, sp_help), errors inside a procedure, a long name,
// LOB parameters up to 1 MB, and every type as an output. Run against the
// iso_1 16.0 server and the utf8 15.7 one (docs/TESTING.md).

import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { type Connection, connect } from '../../src/connection.ts';
import { ServerError } from '../../src/errors.ts';
import { sql } from '../../src/sql/statement.ts';
import { describeIntegration, serverConfig } from '../helpers/server.ts';

const { host, port, user, password, database } = serverConfig;

const open: Connection[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

async function connection(): Promise<Connection> {
  const conn = await connect({ host, port, user, password, database });
  open.push(conn);
  return conn;
}

async function serverError(promise: Promise<unknown>): Promise<ServerError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ServerError);
  return error as ServerError;
}

/** Longer than 30 characters, ASE's limit before 15.0. */
const LONG_NAME = `m54_${'long_procedure_name_'.repeat(3)}x`;

const PROCEDURES: Record<string, string> = {
  m54_io: `@a int, @b varchar(20) output, @c int = 7 output
    as begin
      select @b = 'out' + convert(varchar, @a)
      select @c = @c + 1
      select @a as echo
      return 42
    end`,
  m54_err: `@o varchar(10) output
    as begin
      select 1 as a
      raiserror 50001 'custom failure %1!', 'x'
      select @o = 'after'
      return 9
    end`,
  m54_abort: `@o int output
    as begin
      select @o = 1
      select convert(int, 'abc')
      select @o = 2
      return 4
    end`,
  m54_types: `@i int, @bi bigint = null output, @dt datetime = null output,
      @d date = null output, @bdt bigdatetime = null output, @m money = null output,
      @n numeric(10,2) = null output, @f float = null output, @b bit = 0 output,
      @vb varbinary(20) = null output, @ui unsigned int = null output,
      @uv univarchar(20) = null output
    as begin
      select @bi = @i * 1000000000000, @dt = '2026-01-02 03:04:05.123', @d = '2026-01-02',
        @bdt = '2026-01-02 03:04:05.123456', @m = 12.3456, @n = 12.34, @f = 1.5, @b = 1,
        @vb = 0xdeadbeef, @ui = 4294967295, @uv = @uv + '!'
      return @i
    end`,
  m54_long_out: `@v varchar(1000) output, @vb varbinary(1000) output
    as select @v = replicate('x', 600), @vb = convert(varbinary(1000), replicate('y', 700))`,
  m54_lob: `@t text, @i image, @u unitext
    as select datalength(@t) as t, datalength(@i) as i, datalength(@u) as u,
      substring(@t, 1, 3) as head`,
  m54_echo: `@v varchar(100) = null, @u univarchar(100) = null, @dt datetime = null,
      @n numeric(10, 2) = null
    as select @v as v, @u as u, @dt as dt, @n as n`,
  m54_num: `@n numeric(10,2) output, @b bit = 0 output as select @n = 12.34, @b = 1`,
  // The shape that made ASE 16.0 misread a named numeric of another size (03 §3.2).
  m54_dml: `@t numeric(10,2), @o numeric(10,2) = null output
    as begin
      insert m54_dml_t (total) values (@t)
      select @o = total from m54_dml_t where id = @@identity
      select @t as t
    end`,
  [LONG_NAME]: `@a int as select @a * 2 as dbl`,
};

const TABLES: Record<string, string> = {
  m54_dml_t: '(id int identity, total numeric(10,2) null)',
};

describeIntegration('callProcedure()', () => {
  beforeAll(async () => {
    const conn = await connect({ host, port, user, password, database });
    try {
      for (const [name, columns] of Object.entries(TABLES)) {
        await conn.query(`if object_id('${name}') is not null drop table ${name}`);
        await conn.query(`create table ${name} ${columns}`);
      }
      for (const [name, body] of Object.entries(PROCEDURES)) {
        await conn.query(`if object_id('${name}') is not null drop procedure ${name}`);
        await conn.query(`create procedure ${name} ${body}`);
      }
    } finally {
      await conn.close();
    }
  });

  afterAll(async () => {
    const conn = await connect({ host, port, user, password, database });
    try {
      for (const name of Object.keys(PROCEDURES)) {
        await conn.query(`if object_id('${name}') is not null drop procedure ${name}`);
      }
      for (const name of Object.keys(TABLES)) {
        await conn.query(`if object_id('${name}') is not null drop table ${name}`);
      }
    } finally {
      await conn.close();
    }
  });

  it('input, output and return status, positional', async () => {
    const conn = await connection();
    const result = await conn.callProcedure('m54_io', [5, sql.Output(sql.VarChar)]);
    expect(result.returnStatus).toBe(42);
    expect(result.outputParams).toEqual({ 1: 'out5' });
    expect(result.rows).toEqual([{ echo: 5 }]);
    expect(result.messages).toEqual([]);
  });

  it('named, in any order; in/out values; defaults for what is left out', async () => {
    const conn = await connection();
    const named = await conn.callProcedure('m54_io', {
      c: sql.Output(sql.Int, 100),
      '@b': sql.Output(sql.VarChar(20)),
      a: 6,
    });
    expect(named).toMatchObject({ returnStatus: 42, outputParams: { '@b': 'out6', c: 101 } });
    // @c left out takes its default, 7; not flagged, it doesn't come back.
    const defaulted = await conn.callProcedure('m54_io', { a: 1, b: sql.Output(sql.VarChar) });
    expect(defaulted.outputParams).toEqual({ b: 'out1' });
    const flagged = await conn.callProcedure('m54_io', {
      a: 1,
      b: sql.Output(sql.VarChar),
      c: sql.Output(sql.Int),
    });
    // Flagged with no value, @c is NULL, not its default.
    expect(flagged.outputParams).toEqual({ b: 'out1', c: null });
  });

  it('sp_who and sp_help: system procedures, several result sets', async () => {
    const conn = await connection();
    const who = await conn.callProcedure('sp_who');
    expect(who.returnStatus).toBe(0);
    expect(who.resultSets).toHaveLength(1);
    expect(who.rows.length).toBeGreaterThan(0);
    expect(who.resultSets[0]?.columns.map((c) => c.name)).toContain('loginame');
    const help = await conn.callProcedure('sp_help', ['m54_io'], { rowMode: 'array' });
    expect(help.returnStatus).toBe(0);
    expect(help.resultSets.length).toBeGreaterThanOrEqual(2);
    expect(help.resultSets.flatMap((s) => s.rows).flat()).toContain('@b');
    const one = await conn.callProcedure('sp_who', [String(conn.spid)]);
    expect(one.rows).toHaveLength(1);
  });

  it(`a name over 30 characters: ${LONG_NAME.length}`, async () => {
    const conn = await connection();
    const result = await conn.callProcedure(LONG_NAME, [21]);
    expect(result.rows).toEqual([{ dbl: 42 }]);
    expect(
      (await conn.callProcedure(`${database}..${LONG_NAME}`, { a: 4 }, { recompile: true })).rows,
    ).toEqual([{ dbl: 8 }]);
  });

  it('an error raised inside the procedure: a ServerError with its procedure and line, and what came back', async () => {
    const conn = await connection();
    const error = await serverError(conn.callProcedure('m54_err', [sql.Output(sql.VarChar)]));
    expect(error).toMatchObject({
      code: 'ESERVER',
      number: 50001,
      severity: 16,
      message: 'custom failure x',
      procedure: 'm54_err',
      line: 4,
    });
    // raiserror doesn't stop the procedure.
    expect(error.partial).toMatchObject({
      returnStatus: 9,
      outputParams: { 0: 'after' },
      rows: [{ a: 1 }],
    });
    expect((await conn.callProcedure('m54_io', [1, sql.Output(sql.VarChar)])).returnStatus).toBe(
      42,
    );
  });

  it('an error that aborts the procedure: return status -6, no outputs', async () => {
    const conn = await connection();
    const error = await serverError(conn.callProcedure('m54_abort', [sql.Output(sql.Int)]));
    expect(error).toMatchObject({ number: 249, procedure: 'm54_abort' });
    expect(error.partial).toMatchObject({ returnStatus: -6, outputParams: {} });
  });

  it('server errors about the call itself; the connection stays usable', async () => {
    const conn = await connection();
    const missing = await serverError(conn.callProcedure('m54_no_such_procedure'));
    expect(missing).toMatchObject({ number: 2812 });
    expect(missing.partial).toMatchObject({ returnStatus: -6 });
    // A required parameter left out, or named in another case (201).
    expect(await serverError(conn.callProcedure('m54_io', { a: 1 }))).toMatchObject({
      number: 201,
    });
    // An output flag on a parameter the procedure doesn't declare output (276).
    expect(
      await serverError(
        conn.callProcedure('m54_io', [sql.Output(sql.Int, 1), sql.Output(sql.VarChar)]),
      ),
    ).toMatchObject({ number: 276 });
    // RPC parameters aren't converted from varchar implicitly (257).
    expect(
      await serverError(conn.callProcedure('m54_io', ['5', sql.Output(sql.VarChar)])),
    ).toMatchObject({ number: 257 });
    // The name is never SQL: this is a procedure nobody has.
    const injected = await serverError(conn.callProcedure('m54_io; drop table x --'));
    expect(injected.number).toBe(2812);
    expect((await conn.query('select 1 as one')).rows).toEqual([{ one: 1 }]);
  });

  it('an output numeric with a scale too small: 241, the other outputs in partial', async () => {
    const conn = await connection();
    const error = await serverError(
      conn.callProcedure('m54_num', [sql.Output(sql.Numeric(10, 0)), sql.Output(sql.Bit)]),
    );
    expect(error.number).toBe(241);
    expect(error.partial?.outputParams).toEqual({ 0: null, 1: true });
  });

  it('numeric parameters into a table: at the declared size by name, at any by position', async () => {
    const conn = await connection();
    const named = await conn.callProcedure('m54_dml', {
      t: { type: sql.Decimal(10, 2), value: '1.5' },
      o: sql.Output(sql.Decimal(10, 2)),
    });
    expect(named).toMatchObject({ rows: [{ t: '1.50' }], outputParams: { o: '1.50' } });
    const float = await conn.callProcedure('m54_dml', {
      t: 19.99,
      o: sql.Output(sql.Decimal(10, 2)),
    });
    expect(float).toMatchObject({ rows: [{ t: '19.99' }], outputParams: { o: '19.99' } });
    // Positional parameters convert whatever their size (LIVE, 16.0 and 15.7).
    const positional = await conn.callProcedure('m54_dml', [
      { type: sql.Decimal(12, 4), value: '2.25' },
      sql.Output(sql.Decimal(38, 4)),
    ]);
    expect(positional).toMatchObject({ rows: [{ t: '2.25' }], outputParams: { 1: '2.2500' } });
    const { rows } = await conn.query('select total from m54_dml_t order by id', undefined, {
      rowMode: 'array',
    });
    expect(rows.slice(-3)).toEqual([['1.50'], ['19.99'], ['2.25']]);
    // A positional one may leave its size out: it goes at the value's own, as jConnect's does.
    const unsized = await conn.callProcedure('m54_dml', [{ type: sql.Decimal, value: '3.5' }]);
    expect(unsized).toMatchObject({ rows: [{ t: '3.50' }] });
    const last = await conn.query('select max(id) id from m54_dml_t');
    const stored = await conn.query('select total from m54_dml_t where id = ?', [last.rows[0]?.id]);
    expect(stored.rows).toEqual([{ total: '3.50' }]);
    // A named numeric without its size is refused before anything is sent.
    const error = await conn
      .callProcedure('m54_dml', { t: { type: sql.Decimal, value: '1.5' } })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'EPARAM' });
  });

  it('every type as an output, at its declared size or as wide as it goes', async () => {
    const conn = await connection();
    const result = await conn.callProcedure('m54_types', {
      i: 3,
      bi: sql.Output(sql.BigInt),
      dt: sql.Output(sql.DateTime),
      d: sql.Output(sql.Date),
      bdt: sql.Output(sql.BigDateTime),
      m: sql.Output(sql.Money),
      n: sql.Output(sql.Numeric(10, 2)),
      f: sql.Output(sql.Float),
      b: sql.Output(sql.Bit),
      vb: sql.Output(sql.VarBinary),
      ui: sql.Output(sql.UnsignedInt),
      uv: sql.Output(sql.UniVarChar, '中文 ✓'),
    });
    expect(result.returnStatus).toBe(3);
    expect(result.outputParams).toEqual({
      bi: 3_000_000_000_000n,
      dt: '2026-01-02 03:04:05.123',
      d: '2026-01-02',
      bdt: '2026-01-02 03:04:05.123456',
      m: '12.3456',
      n: '12.34',
      f: 1.5,
      b: true,
      vb: Buffer.from('deadbeef', 'hex'),
      ui: 4294967295,
      uv: '中文 ✓!',
    });
  });

  it('a char or binary output comes back whole, unless a length cuts it', async () => {
    const conn = await connection();
    const whole = await conn.callProcedure('m54_long_out', [
      sql.Output(sql.VarChar),
      sql.Output(sql.VarBinary),
    ]);
    expect(whole.outputParams).toEqual({ 0: 'x'.repeat(600), 1: Buffer.alloc(700, 'y') });
    const cut = await conn.callProcedure('m54_long_out', [
      sql.Output(sql.VarChar(10)),
      sql.Output(sql.VarBinary(255)),
    ]);
    expect(cut.outputParams).toEqual({ 0: 'x'.repeat(10), 1: Buffer.alloc(255, 'y') });
  });

  it('text, image and unitext parameters up to 1 MB (BLOB), and small ones', async () => {
    const conn = await connection();
    const mb = 1 << 20;
    const big = await conn.callProcedure('m54_lob', {
      t: 'a'.repeat(mb),
      i: Buffer.alloc(mb, 1),
      u: { type: sql.UniText, value: '中'.repeat(mb / 2) },
    });
    expect(big.rows).toEqual([{ t: mb, i: mb, u: mb, head: 'aaa' }]);
    const small = await conn.callProcedure('m54_lob', {
      t: { type: sql.Text, value: 'hey' },
      i: { type: sql.Image, value: Buffer.from('a') },
      u: null,
    });
    expect(small.rows).toEqual([{ t: 3, i: 1, u: null, head: 'hey' }]);
  });

  it('values convert to the parameter types: a Date to datetime, NULLs untyped, Unicode', async () => {
    const conn = await connection();
    const { rows } = await conn.callProcedure('m54_echo', {
      v: 'plain',
      u: 'café 中文',
      dt: new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 123)),
      n: { type: sql.Decimal(10, 2), value: '1.25' },
    });
    expect(rows).toEqual([
      { v: 'plain', u: 'café 中文', dt: '2026-01-02 03:04:05.123', n: '1.25' },
    ]);
    const nulls = await conn.callProcedure('m54_echo', [null, null, null, null]);
    expect(nulls.rows).toEqual([{ v: null, u: null, dt: null, n: null }]);
  });

  it('runs in turn with queries on one connection', async () => {
    const conn = await connection();
    const results = await Promise.all([
      conn.query('select 1 as a'),
      conn.callProcedure('m54_io', [2, sql.Output(sql.VarChar)]),
      conn.query('select 3 as c'),
      conn.callProcedure(LONG_NAME, [5]),
    ]);
    expect(results.map((r) => r.rows)).toEqual([
      [{ a: 1 }],
      [{ echo: 2 }],
      [{ c: 3 }],
      [{ dbl: 10 }],
    ]);
    expect(results[1]).toMatchObject({ outputParams: { 1: 'out2' } });
  });
});
