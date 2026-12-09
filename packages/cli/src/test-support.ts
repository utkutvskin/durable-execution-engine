import { createIsolatedDatabase, type IsolatedSchema } from "../../core/src/db/test-harness.ts";
import type { ClockSource, Pool } from "@dee/core";
import { startDevEnvironment, type DevEnvironment } from "./dev-environment.ts";
import type { WorkflowModule } from "./modules.ts";

/**
 * A dev environment over an isolated schema, for tests. `close` stops the
 * environment and drops the schema.
 */
export interface TestEnvironment {
  readonly database: IsolatedSchema;
  readonly environment: DevEnvironment;
  readonly errors: unknown[];
  close(): Promise<void>;
}

/**
 * How `startTestEnvironment` builds its environment. `wrapPool` replaces
 * the pool the environment runs on, for example with a slower one, while
 * `database.pool` stays the unwrapped pool of the schema.
 */
export interface TestEnvironmentOptions {
  readonly clock?: ClockSource;
  readonly wrapPool?: (pool: Pool) => Pool;
}

/**
 * Starts a `DevEnvironment` for `module` on a free port in a fresh schema.
 * Errors the engine survives are collected in `errors`.
 */
export async function startTestEnvironment(
  module: WorkflowModule,
  options: TestEnvironmentOptions = {},
): Promise<TestEnvironment> {
  const database = await createIsolatedDatabase();
  const errors: unknown[] = [];
  const environment = await startDevEnvironment({
    pool: options.wrapPool === undefined ? database.pool : options.wrapPool(database.pool),
    module,
    port: 0,
    migrate: false,
    loopIntervalMs: 20,
    pollIntervalMs: 5,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    onError: (error) => {
      errors.push(error);
    },
  });
  return {
    database,
    environment,
    errors,
    async close(): Promise<void> {
      await environment.stop();
      await database.close();
    },
  };
}

/**
 * The database url that reaches `schema` through `search_path`, for tests
 * of commands that open their own pool.
 */
export function urlForSchema(schema: string, base = process.env["DATABASE_URL"]): string {
  const url = new URL(base ?? "postgres://dee:dee@localhost:5432/dee");
  url.searchParams.set("options", `-c search_path=${schema}`);
  return url.toString();
}
