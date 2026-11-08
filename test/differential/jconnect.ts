// Runs SQL through SAP's jConnect, the oracle of the differential tests:
// tools/jdbc-capture/Scenarios.java in its `corpus` mode, every case in one
// JVM on one connection. Needs Java 17+ and jconn4.jar (JCONNECT_JAR, or
// .cache/jars/jconn4.jar, which `tools/dev-setup.sh --jconnect` extracts).

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

/** A column as jConnect's ResultSetMetaData describes it. */
export interface JdbcColumn {
  readonly name: string;
  /** `getColumnTypeName()`: ASE's name, but `double precision` for float. */
  readonly type: string;
  /** `java.sql.Types`. */
  readonly jdbcType: number;
  readonly precision: number;
  readonly scale: number;
  readonly nullable: boolean;
}

export interface JdbcResultSet {
  readonly columns: readonly JdbcColumn[];
  /** `getString()` of each value, binary types as lowercase hex. */
  readonly rows: readonly (readonly (string | null)[])[];
}

export interface JdbcError {
  /** The server's message number; 0 for jConnect's own errors. */
  readonly code: number;
  readonly sqlState: string | null;
  readonly message: string | null;
}

/** What one case returned, in order. */
export type JdbcEvent =
  | { readonly resultSet: JdbcResultSet }
  | { readonly updateCount: number }
  | { readonly error: JdbcError };

export interface JdbcLogin {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

/** The jConnect jar: `JCONNECT_JAR`, else the one tools/lib.sh extracts. */
export function jconnectJar(): string {
  const jar = process.env.JCONNECT_JAR || join(ROOT, '.cache/jars/jconn4.jar');
  if (!existsSync(jar)) {
    throw new Error(
      `jConnect not found at ${jar}: run tools/dev-setup.sh --jconnect (extracts it from ` +
        'datagrip/sybase:16.0, a 3.3 GB pull) or set JCONNECT_JAR',
    );
  }
  return jar;
}

/** Runs every batch through jConnect, and returns what each one returned. */
export async function runJConnect(
  batches: readonly string[],
  login: JdbcLogin,
  timeoutMs = 240_000,
): Promise<JdbcEvent[][]> {
  for (const sql of batches) {
    if (/^go[ \t]*\r?$/m.test(sql)) throw new Error(`a line holding only "go" in: ${sql}`);
  }
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      'java',
      [
        '-cp',
        jconnectJar(),
        join(ROOT, 'tools/jdbc-capture/Scenarios.java'),
        'jconnect',
        login.host,
        String(login.port),
        'corpus',
      ],
      {
        env: {
          ...process.env,
          ASE_USER: login.user,
          ASE_PASSWORD: login.password,
          ASE_DATABASE: login.database,
          // The harness's own settings, which would change jConnect's session.
          JDBC_PROPS: '',
          JSON: '',
        },
        maxBuffer: 1 << 30,
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
      },
      (error, out, err) => {
        if (error) reject(new Error(`jConnect failed: ${error.message}\n${err}\n${out}`));
        else resolve(out);
      },
    );
    // A JVM that exits before reading it all (no Java 17, a refused login)
    // breaks the pipe; the exit itself is the error to report.
    child.stdin?.on('error', () => {});
    child.stdin?.end(batches.map((sql) => `${sql}\ngo\n`).join(''));
  });
  return parseCorpusOutput(stdout, batches.length);
}

/** Splits the corpus mode's JSON lines into each case's events. */
export function parseCorpusOutput(stdout: string, cases: number): JdbcEvent[][] {
  const results: JdbcEvent[][] = [];
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue;
    let item: Record<string, unknown>;
    try {
      item = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // The scenario's own failure (no connection, say) prints as text.
      throw new Error(`jConnect: ${line}`);
    }
    if (typeof item.case === 'number') {
      if (item.case !== results.length) throw new Error(`jConnect: case ${item.case} out of order`);
      results.push([]);
      continue;
    }
    const current = results.at(-1);
    if (current === undefined) throw new Error(`jConnect: output before the first case: ${line}`);
    if ('columns' in item) current.push({ resultSet: item as unknown as JdbcResultSet });
    else if (typeof item.updateCount === 'number') current.push({ updateCount: item.updateCount });
    else if ('error' in item) current.push({ error: item.error as JdbcError });
    else throw new Error(`jConnect: unexpected output: ${line}`);
  }
  if (results.length !== cases) {
    throw new Error(`jConnect ran ${results.length} of ${cases} cases`);
  }
  return results;
}
