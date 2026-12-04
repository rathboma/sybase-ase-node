// Transactions: commit on success, roll back on a throw, a nested
// transaction as a savepoint, and the same by hand.
//
//   node examples/transaction.mjs

import { connect, IsolationLevel } from 'sybase-ase-node';

const conn = await connect({
  host: process.env.ASE_HOST || '127.0.0.1',
  port: Number(process.env.ASE_PORT || 5000),
  user: process.env.ASE_USER || 'ase_test',
  password: process.env.ASE_PASSWORD || 'ase_test_pw1',
  database: process.env.ASE_DATABASE || 'ase_node_test',
});

async function balances() {
  const { rows } = await conn.query('select name, balance from #accounts order by name');
  return Object.fromEntries(rows.map((r) => [r.name, r.balance]));
}

try {
  await conn.query(`
    create table #accounts (name varchar(20) primary key, balance money not null)
    insert #accounts values ('alice', 100)
    insert #accounts values ('bob', 50)`);

  // Resolve to commit. Make every request through `tx`, and await it.
  await conn.transaction(
    async (tx) => {
      await tx.query('update #accounts set balance = balance - ? where name = ?', [30, 'alice']);
      await tx.query('update #accounts set balance = balance + ? where name = ?', [30, 'bob']);
    },
    { isolationLevel: IsolationLevel.SERIALIZABLE },
  );
  console.log('after commit:', await balances()); // alice 70, bob 80

  // Throw to roll back; transaction() rethrows.
  try {
    await conn.transaction(async (tx) => {
      await tx.query("update #accounts set balance = 0 where name = 'alice'");
      throw new Error('changed my mind');
    });
  } catch (error) {
    console.log('rolled back:', error.message, await balances());
  }

  // A nested transaction is a savepoint: its failure undoes only its part.
  await conn.transaction(async (tx) => {
    await tx.query("update #accounts set balance = balance + 1 where name = 'alice'");
    await tx
      .transaction(async (inner) => {
        await inner.query("update #accounts set balance = balance + 1000 where name = 'bob'");
        throw new Error('inner part fails');
      })
      .catch(() => {});
  });
  console.log('outer kept, inner undone:', await balances()); // alice 71, bob 80

  // By hand, as ASE's begin/save/rollback/commit tran.
  await conn.beginTransaction();
  await conn.query("update #accounts set balance = balance + 5 where name = 'bob'");
  await conn.savepoint('before_fee');
  await conn.query("update #accounts set balance = balance - 100 where name = 'bob'");
  await conn.rollback({ savepoint: 'before_fee' });
  console.log('in a transaction:', conn.inTransaction); // true
  await conn.commit();
  console.log('by hand:', await balances(), 'in a transaction:', conn.inTransaction);
} finally {
  await conn.close();
}
