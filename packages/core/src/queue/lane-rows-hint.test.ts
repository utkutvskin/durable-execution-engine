import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { retireFinishedTasks } from "../retention/task-retirement.ts";
import {
  ALL_DEQUEUE_FEATURES,
  buildDequeueStatement,
  type DequeueFeatures,
} from "./dequeue-statement.ts";

const QUEUE = "rows-hint/workflows";

const EVERY_FEATURE_OFF: DequeueFeatures = {
  priorities: false,
  concurrencyKeys: false,
  stickiness: false,
  pauses: false,
};

describe("the rows hint of open_dequeue_lanes", () => {
  let database: IsolatedSchema;
  let jitAboveCost: number;
  let declaredRows: number[];

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    const declared = await database.pool.query<{ prorows: number }>(
      `select prorows from pg_proc
       where proname = 'open_dequeue_lanes' and pronamespace = current_schema()::regnamespace`,
    );
    declaredRows = declared.rows.map((row) => row.prorows);
    const namespace = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    const namespaceId = namespace.rows[0]?.id ?? "";
    const run = await database.pool.query<{ id: string }>(
      "insert into workflow_runs (namespace_id, workflow_type) values ($1, 'churn') returning id",
      [namespaceId],
    );
    const runId = run.rows[0]?.id ?? "";
    await database.pool.query(
      `insert into tasks (namespace_id, run_id, queue_name, task_type, payload)
       select $1, $2, $3, 'STEP_TASK', jsonb_build_object('n', i)
       from generate_series(1, 30000) as i`,
      [namespaceId, runId, QUEUE],
    );
    await database.pool.query(
      `update tasks set state = 'COMPLETED', lease_seq = nextval('task_lease_seq'),
                        updated_at = now() - interval '1 hour'`,
    );
    await retireFinishedTasks(database.pool, { before: new Date(), limit: 30_000 });
    await database.pool.query("vacuum analyze tasks");
    await database.pool.query(
      `insert into tasks (namespace_id, run_id, queue_name, task_type, payload)
       values ($1, $2, $3, 'STEP_TASK', '{}')`,
      [namespaceId, runId, QUEUE],
    );
    const threshold = await database.pool.query<{ cost: string }>(
      "select current_setting('jit_above_cost') as cost",
    );
    jitAboveCost = Number(threshold.rows[0]?.cost);
  });

  afterAll(async () => {
    await database.close();
  });

  async function estimatedCost(features: DequeueFeatures, rows: number): Promise<number> {
    await database.pool.query(
      `alter function open_dequeue_lanes(text, text[]) rows ${String(rows)}`,
    );
    const statement = buildDequeueStatement(
      {
        queueName: QUEUE,
        now: null,
        visibilityTimeoutMs: 1_000,
        limit: 1,
        workerId: null,
        workerVersion: null,
        stickyFor: "worker-a",
        poisonThreshold: 3,
        taskTypes: ["WORKFLOW_TASK", "STEP_TASK"],
      },
      undefined,
      features,
    );
    const plan = await database.pool.query<{
      "QUERY PLAN": [{ Plan: { "Total Cost": number } }];
    }>(`explain (format json) ${statement.text}`, [...statement.values]);
    return plan.rows[0]?.["QUERY PLAN"][0].Plan["Total Cost"] ?? Number.POSITIVE_INFINITY;
  }

  it("keeps the dequeue with every feature on under a tenth of jit_above_cost only with the hint", async () => {
    expect(await estimatedCost(ALL_DEQUEUE_FEATURES, 10)).toBeLessThan(jitAboveCost / 10);
    expect(await estimatedCost(ALL_DEQUEUE_FEATURES, 1000)).toBeGreaterThan(jitAboveCost / 10);
  });

  it("costs less with every feature off than with every feature on, with or without the hint", async () => {
    for (const rows of [10, 1000]) {
      expect(await estimatedCost(EVERY_FEATURE_OFF, rows)).toBeLessThan(
        await estimatedCost(ALL_DEQUEUE_FEATURES, rows),
      );
    }
  });

  it("is declared with rows 10 by the migrations", () => {
    expect(declaredRows).toEqual([10]);
  });
});
