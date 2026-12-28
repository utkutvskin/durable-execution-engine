import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";

const PRIMING_CALLS = 10;
const BACKLOG_RUNS = 5_000;
const MEASURED_CALLS = 20;
const MAX_ROWS_READ_PER_CALL = 5;

describe("the plan of a workflow task lookup cached while tasks was empty", () => {
  let database: IsolatedSchema;
  let namespaceId: string;

  beforeEach(async () => {
    database = await createIsolatedDatabase();
    const namespace = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    namespaceId = namespace.rows[0]?.id ?? "";
  });

  afterEach(async () => {
    await database.close();
  });

  async function inRolledBackTransaction(work: (client: PoolClient) => Promise<void>) {
    const client = await database.pool.connect();
    try {
      await client.query("begin");
      await work(client);
    } finally {
      await client.query("rollback");
      client.release();
    }
  }

  async function seedRuns(client: PoolClient): Promise<string[]> {
    const runs = await client.query<{ id: string }>(
      `insert into workflow_runs (namespace_id, workflow_type, status, queue_name)
       select $1, 'sleeper', 'RUNNING', 'default' from generate_series(1, $2)
       returning id`,
      [namespaceId, PRIMING_CALLS + BACKLOG_RUNS + MEASURED_CALLS],
    );
    return runs.rows.map((run) => run.id);
  }

  async function enqueue(client: PoolClient, runIds: readonly string[]): Promise<string[]> {
    const tasks = await client.query<{ id: string }>(
      `select enqueue_workflow_task($1, run_id, 'default', '{}'::jsonb) as id
       from unnest($2::uuid[]) as batch (run_id)`,
      [namespaceId, runIds],
    );
    return tasks.rows.map((task) => task.id);
  }

  async function insertBacklog(client: PoolClient, runIds: readonly string[]) {
    await client.query(
      `insert into tasks (namespace_id, run_id, queue_name, task_type, payload)
       select $1, run_id, 'default', 'WORKFLOW_TASK', '{}'::jsonb
       from unnest($2::uuid[]) as batch (run_id)`,
      [namespaceId, runIds],
    );
  }

  async function taskRowsRead(client: PoolClient): Promise<number> {
    const read = await client.query<{ rows: string }>(
      `select seq_tup_read + coalesce(idx_tup_fetch, 0) as rows
       from pg_stat_xact_user_tables
       where schemaname = current_schema() and relname = 'tasks'`,
    );
    return Number(read.rows[0]?.rows);
  }

  it.fails("enqueue_workflow_task reads no task of another run behind a backlog", async () => {
    await inRolledBackTransaction(async (client) => {
      const runIds = await seedRuns(client);
      await enqueue(client, runIds.slice(0, PRIMING_CALLS));
      await insertBacklog(client, runIds.slice(PRIMING_CALLS, -MEASURED_CALLS));
      const before = await taskRowsRead(client);

      await enqueue(client, runIds.slice(-MEASURED_CALLS));

      const read = (await taskRowsRead(client)) - before;
      expect(read / MEASURED_CALLS).toBeLessThanOrEqual(MAX_ROWS_READ_PER_CALL);
    });
  });

  it.fails("requeue_task reads no task of another run behind a backlog", async () => {
    await inRolledBackTransaction(async (client) => {
      const runIds = await seedRuns(client);
      const requeue = (taskIds: readonly string[]) =>
        client.query(
          `select requeue_task(task_id, 'PENDING', null, now(), now())
           from unnest($1::uuid[]) as batch (task_id)`,
          [taskIds],
        );
      const [primed = ""] = await enqueue(client, runIds.slice(0, 1));
      await requeue(Array.from({ length: PRIMING_CALLS }, () => primed));
      const measured = await enqueue(client, runIds.slice(-MEASURED_CALLS));
      await insertBacklog(client, runIds.slice(PRIMING_CALLS, -MEASURED_CALLS));
      const before = await taskRowsRead(client);

      await requeue(measured);

      const read = (await taskRowsRead(client)) - before;
      expect(read / MEASURED_CALLS).toBeLessThanOrEqual(MAX_ROWS_READ_PER_CALL);
    });
  });
});
