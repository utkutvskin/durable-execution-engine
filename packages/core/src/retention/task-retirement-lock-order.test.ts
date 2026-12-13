import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PoolClient } from "pg";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { retireFinishedTasks } from "./task-retirement.ts";

const QUEUE = "retire";
const SETTLED = new Date("2026-06-01T08:00:00.000Z");
const BEFORE = new Date("2026-06-02T08:00:00.000Z");

describe("finished task retirement lock order", () => {
  let database: IsolatedSchema;
  let namespaceId: string;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await database.pool.query("truncate namespaces cascade");
    const namespace = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    namespaceId = namespace.rows[0]?.id ?? "";
  });

  async function runWithCompletedTask(settledAt: Date): Promise<string> {
    const run = await database.pool.query<{ id: string }>(
      "insert into workflow_runs (namespace_id, workflow_type, queue_name) values ($1, 'retire', $2) returning id",
      [namespaceId, QUEUE],
    );
    const runId = run.rows[0]?.id ?? "";
    await database.pool.query(
      `insert into tasks (namespace_id, run_id, queue_name, task_type, state, updated_at)
       values ($1, $2, $3, 'STEP_TASK', 'COMPLETED', $4)`,
      [namespaceId, runId, QUEUE, settledAt],
    );
    return runId;
  }

  async function blockedBy(pid: number): Promise<boolean> {
    const result = await database.pool.query(
      "select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
      [pid],
    );
    return result.rowCount !== null && result.rowCount > 0;
  }

  async function retireWhileDeciding(
    holder: PoolClient,
    first: string,
    second: string,
  ): Promise<PromiseSettledResult<unknown>[]> {
    await holder.query("begin");
    const pid = await holder.query<{ pid: number }>("select pg_backend_pid() as pid");
    await holder.query("select 1 from workflow_runs where id = $1 for update", [second]);
    const progress = { settled: false };
    const retire = retireFinishedTasks(database.pool, { before: BEFORE, limit: 10 }).finally(() => {
      progress.settled = true;
    });
    const holderPid = pid.rows[0]?.pid ?? 0;
    while (!progress.settled && !(await blockedBy(holderPid))) {
      await holder.query("select 1");
    }
    const decide = holder.query("select 1 from workflow_runs where id = $1 for update", [first]);
    const outcomes = await Promise.allSettled([decide, retire]);
    await holder.query(
      outcomes.every((outcome) => outcome.status === "fulfilled") ? "commit" : "rollback",
    );
    return outcomes;
  }

  it("retires tasks while a decision holds one run and then locks another, without a deadlock", async () => {
    const first = await runWithCompletedTask(SETTLED);
    const second = await runWithCompletedTask(new Date(SETTLED.getTime() + 1000));
    const holder = await database.pool.connect();
    try {
      const outcomes = await retireWhileDeciding(holder, first, second);
      expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
    } finally {
      holder.release();
    }
  });

  it("leaves the task of a held run for the next pass and retires it once the run is free", async () => {
    const free = await runWithCompletedTask(SETTLED);
    const held = await runWithCompletedTask(SETTLED);
    const holder = await database.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from workflow_runs where id = $1 for update", [held]);
      expect(await retireFinishedTasks(database.pool, { before: BEFORE, limit: 10 })).toBe(1);
      await holder.query("commit");
    } finally {
      holder.release();
    }
    const retired = await database.pool.query<{ run_id: string }>(
      "select run_id from task_history",
    );
    expect(retired.rows.map((row) => row.run_id)).toEqual([free]);

    expect(await retireFinishedTasks(database.pool, { before: BEFORE, limit: 10 })).toBe(1);
    const left = await database.pool.query("select 1 from tasks where run_id = $1", [held]);
    expect(left.rowCount).toBe(0);
  });
});
