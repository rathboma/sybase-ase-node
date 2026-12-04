// A connection pool: one-off requests, a connection held for a while,
// a transaction, and stats.
//
//   node examples/pool.mjs

import { createPool } from 'sybase-ase-node';

const pool = createPool({
  host: process.env.ASE_HOST || '127.0.0.1',
  port: Number(process.env.ASE_PORT || 5000),
  user: process.env.ASE_USER || 'ase_test',
  password: process.env.ASE_PASSWORD || 'ase_test_pw1',
  database: process.env.ASE_DATABASE || 'ase_node_test',
  max: 4,
  idleTimeoutMs: 10_000,
  acquireTimeoutMs: 5_000,
});

try {
  // Each request takes a connection and gives it back. Ten at once share
  // the four connections, waiting their turn.
  const spids = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      pool.query('select @@spid as spid, ? as n', [i]).then((r) => r.rows[0].spid),
    ),
  );
  console.log(
    'served by sessions',
    [...new Set(spids)].sort((a, b) => a - b),
    pool.stats,
  );

  // Hold one connection for several requests: a temp table lives on it.
  await pool.withConnection(async (conn) => {
    await conn.query('create table #scratch (n int)');
    try {
      await conn.query(
        'insert #scratch select number from master..spt_values where type = ? and number < 5',
        ['P'],
      );
      const { rows } = await conn.query('select sum(n) as total from #scratch');
      console.log('sum on one connection:', rows[0].total);
    } finally {
      // The pool doesn't drop temp tables: the next holder would find it.
      await conn.query('drop table #scratch');
    }
  });

  // `await using` gives it back at the end of the scope (Node 24+). On
  // Node 22, call release() in a finally block instead.
  const conn = await pool.acquire();
  try {
    for await (const row of conn
      .execute('select top 3 name from sysobjects order by name')
      .rows()) {
      console.log('streamed:', row.name);
    }
  } finally {
    await conn.release();
  }

  // A transaction on a connection of its own.
  const now = await pool.transaction(async (tx) => {
    const { rows } = await tx.query('select getdate() as now');
    return rows[0].now;
  });
  console.log('transaction returned', now);
} finally {
  // Waits for work in flight, then closes every connection.
  await pool.end();
}
