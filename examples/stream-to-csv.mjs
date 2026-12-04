// Stream a query's rows to a CSV file in bounded memory.
//
//   node examples/stream-to-csv.mjs [out.csv]
//
// execute() hands rows over as they arrive and stops reading from the
// server while too many wait, so a result of any size fits in memory.
// Waiting for the file stream's 'drain' carries that backpressure through
// to the server.

import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'sybase-ase-node';

const out = process.argv[2] ?? join(tmpdir(), 'sybase-ase-node-export.csv');

const conn = await connect({
  host: process.env.ASE_HOST || '127.0.0.1',
  port: Number(process.env.ASE_PORT || 5000),
  user: process.env.ASE_USER || 'ase_test',
  password: process.env.ASE_PASSWORD || 'ase_test_pw1',
  database: process.env.ASE_DATABASE || 'ase_node_test',
  // Dates as JS Dates rather than strings, read as UTC.
  types: { dateTime: 'date' },
});

/** One CSV field: quoted when it has to be, per RFC 4180. */
function field(value) {
  if (value === null) return '';
  const text =
    value instanceof Date
      ? value.toISOString()
      : Buffer.isBuffer(value)
        ? value.toString('hex')
        : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

const file = createWriteStream(out);
let rows = 0;
try {
  // Every object in the database crossed with a small sequence: a few
  // thousand rows. Point it at your own big table.
  const execution = conn.execute(
    `select o.id, o.name, o.type, o.crdate, n.number
       from sysobjects o, master..spt_values n
      where n.type = 'P' and n.number < 20
      order by o.id, n.number`,
    [],
    { rowMode: 'array', highWaterMark: 500 },
  );
  for await (const event of execution) {
    let line;
    if (event.kind === 'columns') line = event.columns.map((c) => field(c.name)).join(',');
    else if (event.kind === 'row') {
      line = event.row.map(field).join(',');
      rows++;
    } else continue; // 'done', 'message', 'returnStatus'...
    // write() returns false once the file's buffer is full: wait for it.
    if (!file.write(`${line}\r\n`)) await once(file, 'drain');
  }
} finally {
  file.end();
  await once(file, 'close');
  await conn.close();
}
console.log(`wrote ${rows} rows to ${out}`);
