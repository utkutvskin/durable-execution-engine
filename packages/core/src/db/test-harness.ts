import { randomUUID } from "node:crypto";
import pg from "pg";
import type { Pool } from "pg";
import { resolveDatabaseUrl, type DatabaseUrlEnv } from "./env.ts";
import { migrateUp } from "./migrator.ts";

const { Client: ClientConstructor, Pool: PoolConstructor } = pg;

/**
 * A Postgres schema created for a single test file (or a single test),
 * reachable through `pool`, whose connections default to that schema via
 * `search_path`. Call `close` when done to drop the schema and release the
 * pools.
 */
export interface IsolatedSchema {
  readonly schema: string;
  readonly pool: Pool;
  close(): Promise<void>;
}

function generateSchemaName(): string {
  return `test_${randomUUID().replaceAll("-", "")}`;
}

const ignoreConnectionError = (): void => undefined;

function survivingDisconnects(pool: Pool): Pool {
  pool.on("error", ignoreConnectionError);
  pool.on("connect", (client) => {
    client.on("error", ignoreConnectionError);
  });
  return pool;
}

async function runAdminStatement(connectionString: string, sql: string): Promise<void> {
  const admin = new ClientConstructor({ connectionString });
  admin.on("error", ignoreConnectionError);
  await admin.connect();
  try {
    await admin.query(sql);
  } finally {
    await admin.end();
  }
}

/**
 * Creates a fresh, empty Postgres schema and returns a pool scoped to it
 * via `search_path`. No migrations are applied; callers that need tables
 * run `migrateUp` themselves, or use `createIsolatedDatabase`. The database
 * is the one `env` names (`process.env` unless given). No connection is
 * held between the creation of the schema and `close`, so the server may
 * restart in between. A connection the server closes, idle or in use,
 * fails only the queries it carries and is never an unhandled error, and
 * the admin connection that creates or drops the schema is closed before
 * the call resolves.
 */
export async function createIsolatedSchema(
  env: DatabaseUrlEnv = process.env,
): Promise<IsolatedSchema> {
  const connectionString = resolveDatabaseUrl(env);
  const schema = generateSchemaName();

  await runAdminStatement(connectionString, `create schema "${schema}"`);

  const pool = survivingDisconnects(
    new PoolConstructor({ connectionString, options: `-c search_path=${schema}` }),
  );

  return {
    schema,
    pool,
    async close(): Promise<void> {
      await pool.end();
      await runAdminStatement(connectionString, `drop schema if exists "${schema}" cascade`);
    },
  };
}

/**
 * Creates a fresh, isolated Postgres schema with every migration applied.
 * Intended for one call per test file: two concurrently running test files
 * each get their own schema and cannot see each other's rows. The database
 * is the one `env` names (`process.env` unless given).
 */
export async function createIsolatedDatabase(
  env: DatabaseUrlEnv = process.env,
): Promise<IsolatedSchema> {
  const isolatedSchema = await createIsolatedSchema(env);
  await migrateUp(isolatedSchema.pool);
  return isolatedSchema;
}
