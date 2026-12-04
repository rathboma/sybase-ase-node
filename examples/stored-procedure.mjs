// Call stored procedures: input and output parameters, the return status,
// result sets, and an error raised inside a procedure.
//
//   node examples/stored-procedure.mjs

import { connect, ServerError, sql } from 'sybase-ase-node';

const conn = await connect({
  host: process.env.ASE_HOST || '127.0.0.1',
  port: Number(process.env.ASE_PORT || 5000),
  user: process.env.ASE_USER || 'ase_test',
  password: process.env.ASE_PASSWORD || 'ase_test_pw1',
  database: process.env.ASE_DATABASE || 'ase_node_test',
});

try {
  // `create procedure` takes the rest of its batch as its body: send it alone.
  await conn.query(
    `if object_id('example_order_total') is not null drop procedure example_order_total`,
  );
  await conn.query(`
    create procedure example_order_total
      @order_id int,
      @discount numeric(5, 2) = 0,
      @total numeric(10, 2) output,
      @lines int output
    as
      if @order_id < 0
      begin
        raiserror 20001 'order %1! does not exist', @order_id
        return 1
      end
      select 'A-1' as sku, 2 as qty union all select 'B-7', 1
      select @lines = 2, @total = 199.90 * (1 - @discount / 100)
      return 0`);

  // Named parameters, as an object. sql.Output(type) marks an output; its
  // value comes back in outputParams under the same name. Give a numeric
  // the procedure's own precision and scale.
  const result = await conn.callProcedure('example_order_total', {
    order_id: 42,
    discount: { type: sql.Numeric(5, 2), value: '10.00' },
    total: sql.Output(sql.Numeric(10, 2)),
    lines: sql.Output(sql.Int),
  });
  console.log('return status:', result.returnStatus); // 0
  console.log('outputs:', result.outputParams); // { total: '179.91', lines: 2 }
  console.table(result.rows); // the first result set

  // Positional parameters, as an array (an undefined there is NULL, not
  // the default). Outputs come back keyed by position.
  const positional = await conn.callProcedure('example_order_total', [
    7,
    { type: sql.Numeric(5, 2), value: '0' },
    sql.Output(sql.Numeric(10, 2)),
    sql.Output(sql.Int),
  ]);
  console.log('positional outputs:', positional.outputParams); // { '2': '199.90', '3': 2 }

  // System procedures return several result sets.
  const help = await conn.callProcedure('sp_help', ['example_order_total']);
  console.log(`sp_help returned ${help.resultSets.length} result sets`);

  // An error inside the procedure rejects with a ServerError once the whole
  // response is in; the connection stays usable.
  try {
    await conn.callProcedure('example_order_total', {
      order_id: -1,
      total: sql.Output(sql.Numeric(10, 2)),
      lines: sql.Output(sql.Int),
    });
  } catch (error) {
    if (!(error instanceof ServerError)) throw error;
    console.log(`error ${error.number} in ${error.procedure} line ${error.line}: ${error.message}`);
    console.log('return status anyway:', error.partial?.returnStatus);
  }
} finally {
  await conn.query('drop procedure example_order_total').catch(() => {});
  await conn.close();
}
