import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultMigrationsDir, type Pool } from "../../packages/core/src/index.ts";

/**
 * The part of an upgrade fixture that rebuilds the recorded database: the
 * migrations the recording release applied with their checksums, the value
 * of every sequence and the rows of every table.
 */
export interface RecordedDatabase {
  readonly recordedWith: string;
  readonly migrations: readonly string[];
  readonly migrationChecksums: Readonly<Record<string, string>>;
  readonly sequences: readonly { sequencename: string; last_value: string | null }[];
  readonly rows: Readonly<Record<string, readonly unknown[]>>;
}

const WRITTEN_BY_MIGRATIONS: ReadonlySet<string> = new Set([
  "schema_migrations",
  "run_event_partitions",
]);

/**
 * Copies the migrations a release shipped into a temporary directory, so
 * `migrateUp` stops at that release. The caller removes the directory.
 */
export async function copyMigrations(recorded: RecordedDatabase): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), `dee-v${recorded.recordedWith}-migrations-`));
  for (const id of recorded.migrations) {
    for (const suffix of [".up.sql", ".down.sql"]) {
      await copyFile(
        path.join(defaultMigrationsDir, `${id}${suffix}`),
        path.join(directory, `${id}${suffix}`),
      );
    }
  }
  return directory;
}

/**
 * Writes the recorded rows and sequence values into a schema at the
 * migration of the recording release, without firing a trigger or checking
 * a foreign key. The tables the migrations fill themselves are left alone.
 */
export async function restoreRows(pool: Pool, recorded: RecordedDatabase): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = replica");
    for (const [table, rows] of Object.entries(recorded.rows)) {
      if (WRITTEN_BY_MIGRATIONS.has(table) || rows.length === 0) {
        continue;
      }
      await client.query(
        `insert into "${table}" select * from json_populate_recordset(null::"${table}", $1::json)`,
        [JSON.stringify(rows)],
      );
    }
    for (const sequence of recorded.sequences) {
      if (sequence.last_value !== null) {
        await client.query("select setval($1, $2::bigint)", [
          sequence.sequencename,
          sequence.last_value,
        ]);
      }
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Polls `condition` until it holds, for at most 30 seconds.
 */
export async function waitUntil(condition: () => Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 3000; attempt += 1) {
    if (await condition()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}
