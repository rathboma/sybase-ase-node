// Catalog queries a database GUI needs (the kind Beekeeper Studio runs):
// databases, tables and views, columns, indexes, keys and procedures, from
// the system tables and ASE's sp_* procedures.
//
//   node examples/catalog.mjs [table]
//
// Given no table, it creates a demo table and procedure in the database
// (ASE_DATABASE), describes them and drops them again; that needs
// `create table` and `create procedure` rights there.

import { connect } from 'sybase-ase-node';

const conn = await connect({
  host: process.env.ASE_HOST || '127.0.0.1',
  port: Number(process.env.ASE_PORT || 5000),
  user: process.env.ASE_USER || 'ase_test',
  password: process.env.ASE_PASSWORD || 'ase_test_pw1',
  database: process.env.ASE_DATABASE || 'ase_node_test',
});

// A table to describe, unless one was named. The demo objects' names
// carry the process id, so two runs at once don't collide.
const demo = process.argv[2] === undefined;
const table = demo ? `example_catalog_orders_${process.pid}` : process.argv[2];
const demoProc = `example_catalog_place_${process.pid}`;

try {
  if (demo) {
    await conn.query(`if object_id('${table}') is not null drop table ${table}`);
    await conn.query(`
      create table ${table} (
        id numeric(10, 0) identity primary key,
        customer varchar(40) not null,
        placed datetime default getdate() not null,
        total money null,
        note univarchar(200) null
      )
      create index ${table}_customer on ${table} (customer, placed desc)`);
    await conn.query(`if object_id('${demoProc}') is not null drop procedure ${demoProc}`);
    await conn.query(`
      create procedure ${demoProc} @customer varchar(40), @total money = null
      as insert ${table} (customer, total) values (@customer, @total)`);
  }

  // Databases on the server. Fully qualified names reach another database
  // (db..table) without a `use`.
  const databases = await conn.query(
    'select name, dbid, suser_name(suid) as owner from master..sysdatabases order by name',
  );
  console.log('databases:', databases.rows.map((d) => d.name).join(', '));

  // Tables (U) and views (V) in the current database, with their owner.
  const tables = await conn.query(`
    select user_name(uid) as owner, name, case type when 'V' then 'view' else 'table' end as kind
      from sysobjects
     where type in ('U', 'V')
     order by owner, name`);
  console.log(`${conn.database} has ${tables.rows.length} tables and views`);

  // Columns, in order, with the type's name, length, precision, scale,
  // nullability and identity. A user type's name is in systypes too.
  const columns = await conn.query(
    `select c.colid as position, c.name, t.name as type, c.length, c.prec as "precision",
            c.scale, convert(bit, c.status & 8) as nullable,
            convert(bit, c.status & 128) as "identity"
       from syscolumns c
       join systypes t on t.usertype = c.usertype
      where c.id = object_id(?)
      order by c.colid`,
    [table],
  );
  console.log(`columns of ${table}:`);
  console.table(columns.rows);

  // Indexes: sp_helpindex is the simple way (it prints a message when there
  // are none). Its columns are index_name, index_keys, index_description...
  const indexes = await conn.callProcedure('sp_helpindex', [table]);
  for (const index of indexes.rows) {
    console.log(
      `index ${index.index_name}: ${index.index_keys.trim()} (${index.index_description})`,
    );
  }

  // The same from sysindexes, one key column at a time with index_col().
  // indid 0 is the table itself (no clustered index), 255 its text/image.
  const keys = await conn.query(
    `select i.name, i.indid, k.number as key_position,
            index_col(o.name, i.indid, k.number, o.uid) as column_name
       from sysobjects o, sysindexes i, master..spt_values k
      where o.id = object_id(?) and i.id = o.id and i.indid between 1 and 254
        and k.type = 'P' and k.number between 1 and i.keycnt
        and index_col(o.name, i.indid, k.number, o.uid) is not null
      order by i.indid, k.number`,
    [table],
  );
  console.table(keys.rows);

  // Primary and foreign keys: sp_helpconstraint lists them as text.
  const constraints = await conn.callProcedure('sp_helpconstraint', [table]);
  for (const c of constraints.rows) console.log(`constraint ${c.name}: ${c.definition}`);

  // Procedures, and a procedure's parameters (they're syscolumns rows too).
  const procedures = await conn.query(
    "select user_name(uid) as owner, name from sysobjects where type = 'P' order by name",
  );
  console.log('procedures:', procedures.rows.map((p) => p.name).join(', '));
  for (const procedure of procedures.rows) {
    const params = await conn.query(
      `select c.name, t.name as type, c.length
         from syscolumns c join systypes t on t.usertype = c.usertype
        where c.id = object_id(?) order by c.colid`,
      [`${procedure.owner}.${procedure.name}`],
    );
    console.log(`  ${procedure.name}(${params.rows.map((p) => `${p.name} ${p.type}`).join(', ')})`);
  }

  // A procedure's or view's source, from syscomments in pieces. The object
  // has to be in the current database.
  const name = demo ? demoProc : procedures.rows[0]?.name;
  if (name !== undefined) {
    const text = await conn.callProcedure('sp_helptext', [name]);
    const source =
      text.resultSets
        .at(-1)
        ?.rows.map((r) => r.text)
        .join('') ?? '';
    console.log(`source of ${name}:\n${source.trim()}`);
  }

  // Everything about one object, as several result sets.
  const help = await conn.callProcedure('sp_help', [table]);
  console.log(`sp_help ${table}: ${help.resultSets.length} result sets`);
} finally {
  if (demo) {
    await conn.query(`drop procedure ${demoProc}`).catch(() => {});
    await conn.query(`drop table ${table}`).catch(() => {});
  }
  await conn.close();
}
