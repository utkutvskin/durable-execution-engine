import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { enqueueWorkflowTaskOnClient, requeueTaskOnClient } from "./workflow-task-enqueue.ts";

const QUEUE = "enqueue-functions";
const EARLY = new Date("2026-06-01T08:00:00.000Z");
const LATE = new Date("2026-06-01T09:00:00.000Z");

interface TaskRow {
  readonly id: string;
  readonly state: string;
  readonly visible_at: Date;
  readonly priority: number;
  readonly concurrency_key: string | null;
  readonly lease_token: string | null;
}

describe("workflow task enqueue functions", () => {
  let database: IsolatedSchema;
  let namespaceId: string;
  let runId: string;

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
    const run = await database.pool.query<{ id: string }>(
      `insert into workflow_runs (namespace_id, workflow_type, queue_name, priority)
       values ($1, 'w', $2, 5) returning id`,
      [namespaceId, QUEUE],
    );
    runId = run.rows[0]?.id ?? "";
  });

  async function task(id: string): Promise<TaskRow | undefined> {
    const result = await database.pool.query<TaskRow>(
      `select id, state, visible_at, priority, concurrency_key, lease_token
       from tasks where id = $1`,
      [id],
    );
    return result.rows[0];
  }

  async function insertTask(columns: {
    readonly taskType: "WORKFLOW_TASK" | "STEP_TASK";
    readonly state: string;
    readonly attempts?: number;
    readonly visibleAt?: Date;
    readonly createdAt?: Date;
    readonly concurrencyKey?: string;
  }): Promise<{ id: string; leaseToken: string | null }> {
    const result = await database.pool.query<{ id: string; lease_token: string | null }>(
      `insert into tasks (namespace_id, run_id, queue_name, task_type, state, attempts,
                          visible_at, created_at, lease_token)
       values ($1, $2, $3, $4, $5, $6, coalesce($7, now()), coalesce($8, now()),
               case when $5 = 'LEASED' then gen_random_uuid() end)
       returning id, lease_token`,
      [
        namespaceId,
        runId,
        QUEUE,
        columns.taskType,
        columns.state,
        columns.attempts ?? 0,
        columns.visibleAt ?? null,
        columns.createdAt ?? null,
      ],
    );
    const row = result.rows[0];
    if (columns.concurrencyKey !== undefined) {
      await database.pool.query(
        "update tasks set concurrency_key = $2, concurrency_limit = 1 where id = $1",
        [row?.id, columns.concurrencyKey],
      );
    }
    return { id: row?.id ?? "", leaseToken: row?.lease_token ?? null };
  }

  function enqueue(visibleAt: Date): Promise<string> {
    return enqueueWorkflowTaskOnClient(database.pool, {
      namespaceId,
      runId,
      queueName: QUEUE,
      payload: { reason: "test" },
      visibleAt,
    });
  }

  it("inserts a workflow task with the run's priority when the run has none pending", async () => {
    const id = await enqueue(LATE);

    expect(await task(id)).toMatchObject({ state: "PENDING", visible_at: LATE, priority: 5 });
  });

  it("replaces an attempted pending task with a new one that keeps its earlier time and its concurrency key", async () => {
    const attempted = await insertTask({
      taskType: "WORKFLOW_TASK",
      state: "PENDING",
      attempts: 2,
      visibleAt: EARLY,
      concurrencyKey: "tenant-a",
    });

    const id = await enqueue(LATE);

    expect(id).not.toBe(attempted.id);
    expect((await task(attempted.id))?.state).toBe("COMPLETED");
    expect(await task(id)).toMatchObject({
      state: "PENDING",
      visible_at: EARLY,
      concurrency_key: "tenant-a",
    });
  });

  it("moves nothing for a lease token that is not the task's", async () => {
    const leased = await insertTask({ taskType: "WORKFLOW_TASK", state: "LEASED" });

    const moved = await requeueTaskOnClient(database.pool, {
      taskId: leased.id,
      fromState: "LEASED",
      leaseToken: "00000000-0000-4000-8000-000000000000",
      at: LATE,
    });

    expect(moved).toBe(false);
    expect(await task(leased.id)).toMatchObject({
      state: "LEASED",
      lease_token: leased.leaseToken,
    });
  });

  it("moves nothing for a task that is not in the state the caller names", async () => {
    const leased = await insertTask({ taskType: "WORKFLOW_TASK", state: "LEASED" });

    const moved = await requeueTaskOnClient(database.pool, {
      taskId: leased.id,
      fromState: "QUARANTINED",
      leaseToken: null,
      at: LATE,
    });

    expect(moved).toBe(false);
    expect((await task(leased.id))?.state).toBe("LEASED");
  });

  it("replaces an attempted pending task older than the requeued one, at the earlier of the two times", async () => {
    const attempted = await insertTask({
      taskType: "WORKFLOW_TASK",
      state: "PENDING",
      attempts: 1,
      visibleAt: EARLY,
      createdAt: EARLY,
    });
    const leased = await insertTask({
      taskType: "WORKFLOW_TASK",
      state: "LEASED",
      createdAt: LATE,
    });

    const moved = await requeueTaskOnClient(database.pool, {
      taskId: leased.id,
      fromState: "LEASED",
      leaseToken: leased.leaseToken,
      at: LATE,
    });

    expect(moved).toBe(true);
    expect((await task(attempted.id))?.state).toBe("COMPLETED");
    expect(await task(leased.id)).toMatchObject({
      state: "PENDING",
      visible_at: EARLY,
      lease_token: null,
    });
  });

  it("requeues a step task without touching the run's pending workflow task", async () => {
    const pending = await insertTask({
      taskType: "WORKFLOW_TASK",
      state: "PENDING",
      visibleAt: LATE,
    });
    const step = await insertTask({ taskType: "STEP_TASK", state: "LEASED" });

    const moved = await requeueTaskOnClient(database.pool, {
      taskId: step.id,
      fromState: "LEASED",
      leaseToken: step.leaseToken,
      at: EARLY,
      delayMs: 1000,
    });

    expect(moved).toBe(true);
    expect(await task(step.id)).toMatchObject({
      state: "PENDING",
      visible_at: new Date(EARLY.getTime() + 1000),
      lease_token: null,
    });
    expect(await task(pending.id)).toMatchObject({ state: "PENDING", visible_at: LATE });
  });
});
