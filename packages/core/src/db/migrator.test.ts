import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedSchema, type IsolatedSchema } from "./test-harness.ts";
import { defaultMigrationsDir, loadMigrations, migrateDown, migrateUp } from "./migrator.ts";

describe("loadMigrations", () => {
  it("pairs up.sql/down.sql files by id and orders them ascending", async () => {
    const migrations = await loadMigrations(defaultMigrationsDir);
    expect(migrations.length).toBeGreaterThan(0);
    expect(migrations[0]?.id).toBe("0001_initial_schema");
    expect(migrations[0]?.up).toContain("create table namespaces");
    expect(migrations[0]?.down).toContain("drop table if exists namespaces");
    const ids = migrations.map((migration) => migration.id);
    expect(ids).toEqual([...ids].sort());
  });
});

describe("migrateUp / migrateDown", () => {
  let database: IsolatedSchema;

  beforeEach(async () => {
    database = await createIsolatedSchema();
  });

  afterEach(async () => {
    await database.close();
  });

  it("applies every migration and records it in schema_migrations", async () => {
    const applied = await migrateUp(database.pool);
    expect(applied).toEqual([
      "0001_initial_schema",
      "0002_run_projection",
      "0003_task_queue",
      "0004_idempotent_results",
      "0005_crash_recovery",
      "0006_retry_and_dead_letters",
      "0007_durable_timers",
      "0008_schedules",
      "0009_child_workflows",
      "0010_continue_as_new",
      "0011_sticky_execution",
      "0012_api_keys",
      "0013_namespace_quotas",
      "0014_task_quarantine",
      "0015_trace_context",
      "0016_hot_query_indexes",
      "0017_one_step_result",
      "0018_run_waiting_marker",
      "0019_run_queue_and_schedule_policy",
      "0020_run_timeouts",
      "0021_start_workflow_function",
      "0022_event_version",
      "0023_external_events",
      "0024_search_attributes",
      "0025_step_heartbeats",
      "0026_task_priorities",
      "0027_concurrency_keys",
      "0028_rate_limits_and_start_policies",
      "0029_pauses_and_schedule_policies",
      "0030_hot_path_functions",
      "0031_one_pending_workflow_task",
      "0032_hot_heartbeats_and_autovacuum",
      "0033_task_wakeups",
      "0034_task_history",
      "0035_closed_run_retention",
      "0036_dequeue_lane_estimate",
      "0037_partitioned_run_events",
      "0038_key_scopes_and_audit_log",
      "0039_reset_and_batches",
      "0040_cancel_timers_at_close",
      "0041_record_waiting_with_decision",
      "0042_worker_heartbeats",
      "0043_fence_step_results",
      "0044_retire_tasks_of_free_runs",
      "0045_workflow_task_enqueue_functions",
      "0046_drop_pending_workflow_task_trigger",
      "0047_read_step_start",
      "0048_open_dequeue_lanes",
      "0049_drop_dequeue_lane_namespaces",
      "0050_start_run",
      "0051_workflow_task_lookup_plans",
    ]);

    const result = await database.pool.query<{ id: string }>(
      "select id from schema_migrations order by id",
    );
    expect(result.rows.map((row) => row.id)).toEqual([
      "0001_initial_schema",
      "0002_run_projection",
      "0003_task_queue",
      "0004_idempotent_results",
      "0005_crash_recovery",
      "0006_retry_and_dead_letters",
      "0007_durable_timers",
      "0008_schedules",
      "0009_child_workflows",
      "0010_continue_as_new",
      "0011_sticky_execution",
      "0012_api_keys",
      "0013_namespace_quotas",
      "0014_task_quarantine",
      "0015_trace_context",
      "0016_hot_query_indexes",
      "0017_one_step_result",
      "0018_run_waiting_marker",
      "0019_run_queue_and_schedule_policy",
      "0020_run_timeouts",
      "0021_start_workflow_function",
      "0022_event_version",
      "0023_external_events",
      "0024_search_attributes",
      "0025_step_heartbeats",
      "0026_task_priorities",
      "0027_concurrency_keys",
      "0028_rate_limits_and_start_policies",
      "0029_pauses_and_schedule_policies",
      "0030_hot_path_functions",
      "0031_one_pending_workflow_task",
      "0032_hot_heartbeats_and_autovacuum",
      "0033_task_wakeups",
      "0034_task_history",
      "0035_closed_run_retention",
      "0036_dequeue_lane_estimate",
      "0037_partitioned_run_events",
      "0038_key_scopes_and_audit_log",
      "0039_reset_and_batches",
      "0040_cancel_timers_at_close",
      "0041_record_waiting_with_decision",
      "0042_worker_heartbeats",
      "0043_fence_step_results",
      "0044_retire_tasks_of_free_runs",
      "0045_workflow_task_enqueue_functions",
      "0046_drop_pending_workflow_task_trigger",
      "0047_read_step_start",
      "0048_open_dequeue_lanes",
      "0049_drop_dequeue_lane_namespaces",
      "0050_start_run",
      "0051_workflow_task_lookup_plans",
    ]);
  });

  it("is idempotent: running migrateUp again applies nothing", async () => {
    await migrateUp(database.pool);
    const secondRun = await migrateUp(database.pool);
    expect(secondRun).toEqual([]);
  });

  it("migrateDown reverts the most recently applied migration", async () => {
    await migrateUp(database.pool);
    const reverted = await migrateDown(database.pool);
    expect(reverted).toEqual(["0051_workflow_task_lookup_plans"]);

    const result = await database.pool.query<{ id: string }>(
      "select id from schema_migrations order by id",
    );
    expect(result.rows.map((row) => row.id)).toEqual([
      "0001_initial_schema",
      "0002_run_projection",
      "0003_task_queue",
      "0004_idempotent_results",
      "0005_crash_recovery",
      "0006_retry_and_dead_letters",
      "0007_durable_timers",
      "0008_schedules",
      "0009_child_workflows",
      "0010_continue_as_new",
      "0011_sticky_execution",
      "0012_api_keys",
      "0013_namespace_quotas",
      "0014_task_quarantine",
      "0015_trace_context",
      "0016_hot_query_indexes",
      "0017_one_step_result",
      "0018_run_waiting_marker",
      "0019_run_queue_and_schedule_policy",
      "0020_run_timeouts",
      "0021_start_workflow_function",
      "0022_event_version",
      "0023_external_events",
      "0024_search_attributes",
      "0025_step_heartbeats",
      "0026_task_priorities",
      "0027_concurrency_keys",
      "0028_rate_limits_and_start_policies",
      "0029_pauses_and_schedule_policies",
      "0030_hot_path_functions",
      "0031_one_pending_workflow_task",
      "0032_hot_heartbeats_and_autovacuum",
      "0033_task_wakeups",
      "0034_task_history",
      "0035_closed_run_retention",
      "0036_dequeue_lane_estimate",
      "0037_partitioned_run_events",
      "0038_key_scopes_and_audit_log",
      "0039_reset_and_batches",
      "0040_cancel_timers_at_close",
      "0041_record_waiting_with_decision",
      "0042_worker_heartbeats",
      "0043_fence_step_results",
      "0044_retire_tasks_of_free_runs",
      "0045_workflow_task_enqueue_functions",
      "0046_drop_pending_workflow_task_trigger",
      "0047_read_step_start",
      "0048_open_dequeue_lanes",
      "0049_drop_dequeue_lane_namespaces",
      "0050_start_run",
    ]);
  });

  it("migrateDown with steps 51 reverts every migration, most recent first", async () => {
    await migrateUp(database.pool);
    const reverted = await migrateDown(database.pool, undefined, 51);
    expect(reverted).toEqual([
      "0051_workflow_task_lookup_plans",
      "0050_start_run",
      "0049_drop_dequeue_lane_namespaces",
      "0048_open_dequeue_lanes",
      "0047_read_step_start",
      "0046_drop_pending_workflow_task_trigger",
      "0045_workflow_task_enqueue_functions",
      "0044_retire_tasks_of_free_runs",
      "0043_fence_step_results",
      "0042_worker_heartbeats",
      "0041_record_waiting_with_decision",
      "0040_cancel_timers_at_close",
      "0039_reset_and_batches",
      "0038_key_scopes_and_audit_log",
      "0037_partitioned_run_events",
      "0036_dequeue_lane_estimate",
      "0035_closed_run_retention",
      "0034_task_history",
      "0033_task_wakeups",
      "0032_hot_heartbeats_and_autovacuum",
      "0031_one_pending_workflow_task",
      "0030_hot_path_functions",
      "0029_pauses_and_schedule_policies",
      "0028_rate_limits_and_start_policies",
      "0027_concurrency_keys",
      "0026_task_priorities",
      "0025_step_heartbeats",
      "0024_search_attributes",
      "0023_external_events",
      "0022_event_version",
      "0021_start_workflow_function",
      "0020_run_timeouts",
      "0019_run_queue_and_schedule_policy",
      "0018_run_waiting_marker",
      "0017_one_step_result",
      "0016_hot_query_indexes",
      "0015_trace_context",
      "0014_task_quarantine",
      "0013_namespace_quotas",
      "0012_api_keys",
      "0011_sticky_execution",
      "0010_continue_as_new",
      "0009_child_workflows",
      "0008_schedules",
      "0007_durable_timers",
      "0006_retry_and_dead_letters",
      "0005_crash_recovery",
      "0004_idempotent_results",
      "0003_task_queue",
      "0002_run_projection",
      "0001_initial_schema",
    ]);

    const result = await database.pool.query<{ id: string }>("select id from schema_migrations");
    expect(result.rows).toEqual([]);
  });

  it("is idempotent: migrateDown with nothing applied is a no-op", async () => {
    const reverted = await migrateDown(database.pool);
    expect(reverted).toEqual([]);
  });

  it("supports a full down-then-up cycle without leaving stray tables", async () => {
    await migrateUp(database.pool);
    await migrateDown(database.pool);
    await migrateUp(database.pool);

    const tables = await database.pool.query<{ table_name: string }>(
      `select table_name from information_schema.tables
       where table_schema = $1 and table_name != 'schema_migrations'
        and table_name !~ '^run_events_p[0-9]{8}$'
       order by table_name`,
      [database.schema],
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual([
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
