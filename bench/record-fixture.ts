// Records bench/fixtures/rows-1000.jsonl: our driver's own session (login,
// setup, FIXTURE_QUERY, logout) against the live server, which the parser
// and replay benchmarks build their million-row response from. Run it
// again when the driver's login or setup changes:
//
//   node bench/record-fixture.ts

import { captureTraffic } from '../src/debug.ts';
import { connect } from '../src/index.ts';
import { benchServer, ensureBenchTable, FIXTURE, FIXTURE_QUERY } from './config.ts';

const server = benchServer();
const setup = await connect(server);
await ensureBenchTable(setup);
await setup.close();

const capture = captureTraffic(FIXTURE);
const conn = await connect({ ...server, debug: capture.hook() });
const result = await conn.query(FIXTURE_QUERY);
await conn.close();
await capture.close();
console.log(`${FIXTURE}: ${result.rows.length} rows, packet size ${conn.packetSize}`);
