// Connect, run a few queries with parameters, read the results, close.
//
//   node examples/basic-query.mjs
//
// Connects to ASE_HOST:ASE_PORT as ASE_USER (the docker test server by
// default: tools/ase.sh up).

import { connect, sql } from 'sybase-ase-node';

const conn = await connect({
  host: process.env.ASE_HOST || '127.0.0.1',
  port: Number(process.env.ASE_PORT || 5000),
  user: process.env.ASE_USER || 'ase_test',
  password: process.env.ASE_PASSWORD || 'ase_test_pw1',
  database: process.env.ASE_DATABASE || 'ase_node_test',
  appName: 'basic-query-example',
});

try {
  console.log(`Connected to ${conn.serverInfo.name} ${conn.serverInfo.version}`);
  console.log(`database ${conn.database}, charset ${conn.charset}, spid ${conn.spid}`);

  // A temp table lives as long as the connection.
  await conn.query(`
    create table #people (
      id int identity primary key,
      name varchar(40) not null,
      born date null,
      salary numeric(10, 2) null
    )`);

  // `?` placeholders take an array; the values never become SQL text.
  await conn.query('insert #people (name, born, salary) values (?, ?, ?)', [
    "Ada O'Brien",
    '1990-12-10',
    { type: sql.Decimal(10, 2), value: '81000.50' },
  ]);

  // `:name` placeholders take an object.
  await conn.query('insert #people (name, born, salary) values (:name, :born, :salary)', {
    name: 'Grace Okafor',
    born: null,
    salary: { type: sql.Decimal(10, 2), value: '95500.00' },
  });

  // Many rows in one round trip: the statement runs once per row.
  const many = await conn.executeMany('insert #people (name, born) values (?, ?)', [
    ['Mei Tanaka', '1985-03-02'],
    ['Omar Haddad', null],
  ]);
  console.log('executeMany row counts:', many.rowCounts);

  // There's no RETURNING in ASE: ask for @@identity in the same batch.
  const { rows: inserted } = await conn.query(
    'insert #people (name) values (?) select @@identity as id',
    ['Linus Park'],
  );
  console.log('new id:', inserted[0].id);

  // numeric comes back as an exact string, date as a 'YYYY-MM-DD' string.
  const { rows, rowCounts } = await conn.query(
    'select id, name, born, salary from #people where salary > ? order by id',
    [50000],
  );
  console.table(rows);
  console.log('row counts:', rowCounts);

  // A batch can return several result sets, and `print` output is a message.
  const result = await conn.query(`
    print 'counting people'
    select count(*) as n from #people
    select max(id) as last_id from #people
  `);
  console.log(result.messages.map((m) => m.message));
  console.log(result.resultSets.map((set) => set.rows[0]));

  // Ask for arrays instead of objects, e.g. when columns share a name.
  const { rows: pairs } = await conn.query(
    'select a.id, b.id from #people a, #people b where a.id < b.id',
    [],
    { rowMode: 'array' },
  );
  console.log('pairs:', pairs);
} finally {
  await conn.close();
}
