import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedDatabase, type IsolatedSchema } from "./test-harness.ts";

describe("initial schema", () => {
  let database: IsolatedSchema;

  beforeEach(async () => {
    database = await createIsolatedDatabase();
  });

  afterEach(async () => {
    await database.close();
  });

  it("rejects a second run_events row with the same (run_id, sequence_number)", async () => {
    const namespace = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('acme') returning id",
    );
    const namespaceId = namespace.rows[0]?.id;
    expect(namespaceId).toBeDefined();

    const run = await database.pool.query<{ id: string }>(
      "insert into workflow_runs (namespace_id, workflow_type) values ($1, 'ship-order') returning id",
      [namespaceId],
    );
    const runId = run.rows[0]?.id;
    expect(runId).toBeDefined();

    await database.pool.query(
      "insert into run_events (run_id, sequence_number, event_type, run_created_at) values ($1, 1, 'run_started', (select created_at from workflow_runs where id = $1))",
      [runId],
    );

    await expect(
      database.pool.query(
        "insert into run_events (run_id, sequence_number, event_type, run_created_at) values ($1, 1, 'run_started', (select created_at from workflow_runs where id = $1))",
        [runId],
      ),
    ).rejects.toThrow(/duplicate key value violates unique constraint/);
  });

  it("defines tasks_state_visible_at_idx as a partial index on (state, visible_at)", async () => {
    const result = await database.pool.query<{ indexdef: string }>(
      "select indexdef from pg_indexes where schemaname = $1 and indexname = 'tasks_state_visible_at_idx'",
      [database.schema],
    );
    expect(result.rows).toHaveLength(1);
    const indexdef = result.rows[0]?.indexdef ?? "";
    expect(indexdef).toMatch(/\(state, visible_at\)/);
    expect(indexdef).toMatch(/WHERE \(state = 'PENDING'::text\)/);
  });

  it("defines the dequeue index on (queue_name, visible_at, created_at, id) for open tasks", async () => {
    const result = await database.pool.query<{ indexname: string; indexdef: string }>(
      `select indexname, indexdef from pg_indexes
       where schemaname = $1 and indexname in ('tasks_queue_order_idx', 'tasks_queue_dequeue_idx')`,
      [database.schema],
    );
    expect(result.rows.map((row) => row.indexname)).toEqual(["tasks_queue_order_idx"]);
    expect(result.rows[0]?.indexdef).toMatch(/\(queue_name, visible_at, created_at, id\)/);
    expect(result.rows[0]?.indexdef).toMatch(/PENDING/);
  });

  it("defines partial indexes for open runs and for the open tasks of a run", async () => {
    const result = await database.pool.query<{ indexname: string; indexdef: string }>(
      `select indexname, indexdef from pg_indexes
       where schemaname = $1 and indexname in ('workflow_runs_open_idx', 'tasks_open_run_idx')
       order by indexname`,
      [database.schema],
    );
    expect(result.rows.map((row) => row.indexname)).toEqual([
      "tasks_open_run_idx",
      "workflow_runs_open_idx",
    ]);
    expect(result.rows[1]?.indexdef).toMatch(/WHERE \(status = 'RUNNING'::text\)/);
  });

  it("creates the six tables named by day 2's scope plus the workflow task results table", async () => {
    const result = await database.pool.query<{ table_name: string }>(
      `select table_name from information_schema.tables
       where table_schema = $1 and table_name != 'schema_migrations'
        and table_name !~ '^run_events_p[0-9]{8}$'
       order by table_name`,
      [database.schema],
    );
    expect(result.rows.map((row) => row.table_name)).toEqual([
      "all_tasks",
      "api_keys",
      "audit_log",
      "batch_operation_targets",
      "batch_operations",
      "concurrency_slot_history",
      "concurrency_slots",
      "dead_letters",
      "event_triggers",
      "event_waits",
      "external_events",
      "namespace_quotas",
      "namespace_retention",
      "namespaces",
      "pauses",
      "pending_starts",
      "rate_limit_admissions",
      "run_event_partitions",
      "run_events",
      "run_events_default",
      "run_events_legacy",
      "run_snapshots",
      "run_stickiness",
      "schedule_triggers",
      "schedules",
      "signal_ids",
      "step_attempts",
      "step_heartbeats",
      "step_results",
      "task_history",
      "tasks",
      "timers",
      "worker_heartbeats",
      "workflow_runs",
      "workflow_task_results",
    ]);
  });
});
