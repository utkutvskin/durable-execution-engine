import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { createJanitor } from "../recovery/janitor.ts";
import { deferLeasedTask } from "../quota/shared-rate-limiter.ts";
import { requeueWithConcurrency } from "./concurrency-keys.ts";
import { createTaskQueue } from "./task-queue.ts";

const QUEUE = "q";

describe("a workflow task handed back to the queue locks its run first", () => {
  let database: IsolatedSchema;
  let namespaceId: string;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    const namespace = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    namespaceId = namespace.rows[0]?.id ?? "";
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await database.pool.query("delete from tasks");
    await database.pool.query("delete from workflow_runs");
  });

  async function leasedWorkflowTask(): Promise<{
    runId: string;
    taskId: string;
    leaseToken: string;
  }> {
    const run = await database.pool.query<{ id: string }>(
      "insert into workflow_runs (namespace_id, workflow_type, queue_name) values ($1, 'w', $2) returning id",
      [namespaceId, QUEUE],
    );
    const runId = run.rows[0]?.id ?? "";
    const queue = createTaskQueue(database.pool);
    await queue.enqueue({ namespaceId, runId, queueName: QUEUE, taskType: "WORKFLOW_TASK" });
    const [leased] = await queue.dequeue({ queueName: QUEUE, visibilityTimeoutMs: 60_000 });
    if (leased === undefined) {
      throw new Error("no task was leased");
    }
    return { runId, taskId: leased.id, leaseToken: leased.leaseToken };
  }

  async function blockedBy(pid: number): Promise<boolean> {
    const result = await database.pool.query(
      "select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
      [pid],
    );
    return result.rowCount !== null && result.rowCount > 0;
  }

  async function taskLockable(taskId: string): Promise<boolean> {
    const probe = await database.pool.connect();
    try {
      await probe.query("begin");
      await probe.query("select 1 from tasks where id = $1 for update nowait", [taskId]);
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === "55P03") {
        return false;
      }
      throw error;
    } finally {
      await probe.query("rollback");
      probe.release();
    }
  }

  async function waitsOnRunWithoutHoldingTask(
    runId: string,
    taskId: string,
    operation: () => Promise<boolean>,
  ): Promise<{ taskFree: boolean; result: boolean }> {
    const holder = await database.pool.connect();
    try {
      await holder.query("begin");
      const pid = await holder.query<{ pid: number }>("select pg_backend_pid() as pid");
      await holder.query("select 1 from workflow_runs where id = $1 for update", [runId]);
      const progress = { settled: false };
      const pending = operation().finally(() => {
        progress.settled = true;
      });
      const holderPid = pid.rows[0]?.pid ?? 0;
      while (!progress.settled && !(await blockedBy(holderPid))) {
        await holder.query("select 1");
      }
      const taskFree = await taskLockable(taskId);
      await holder.query("commit");
      return { taskFree, result: await pending };
    } finally {
      holder.release();
    }
  }

  it("nack waits for the run without holding the task", async () => {
    const { runId, taskId, leaseToken } = await leasedWorkflowTask();
    const queue = createTaskQueue(database.pool);
    expect(
      await waitsOnRunWithoutHoldingTask(runId, taskId, () => queue.nack(taskId, leaseToken)),
    ).toEqual({ taskFree: true, result: true });
  });

  it("deferLeasedTask waits for the run without holding the task", async () => {
    const { runId, taskId, leaseToken } = await leasedWorkflowTask();
    expect(
      await waitsOnRunWithoutHoldingTask(runId, taskId, () =>
        deferLeasedTask(database.pool, { taskId, leaseToken }, new Date()),
      ),
    ).toEqual({ taskFree: true, result: true });
  });

  it("releaseQuarantined waits for the run without holding the task", async () => {
    const { runId, taskId } = await leasedWorkflowTask();
    await database.pool.query(
      `update tasks set state = 'QUARANTINED', lease_token = null, quarantined_at = now(),
         quarantine_reason = 'test' where id = $1`,
      [taskId],
    );
    const janitor = createJanitor(database.pool);
    expect(
      await waitsOnRunWithoutHoldingTask(runId, taskId, () => janitor.releaseQuarantined(taskId)),
    ).toEqual({ taskFree: true, result: true });
  });

  it("requeueWithConcurrency waits for the run without holding the task", async () => {
    const { runId, taskId, leaseToken } = await leasedWorkflowTask();
    expect(
      await waitsOnRunWithoutHoldingTask(runId, taskId, () =>
        requeueWithConcurrency(database.pool, {
          taskId,
          runId,
          leaseToken,
          run: { key: "tenant-a", limit: 1 },
        }),
      ),
    ).toEqual({ taskFree: true, result: true });
  });

  it("an enqueue that merges into the pending workflow task waits for the run without holding that task", async () => {
    const run = await database.pool.query<{ id: string }>(
      "insert into workflow_runs (namespace_id, workflow_type, queue_name) values ($1, 'w', $2) returning id",
      [namespaceId, QUEUE],
    );
    const runId = run.rows[0]?.id ?? "";
    const queue = createTaskQueue(database.pool);
    const pending = await queue.enqueue({
      namespaceId,
      runId,
      queueName: QUEUE,
      taskType: "WORKFLOW_TASK",
      delayMs: 60_000,
    });
    expect(
      await waitsOnRunWithoutHoldingTask(runId, pending, async () => {
        const merged = await queue.enqueue({
          namespaceId,
          runId,
          queueName: QUEUE,
          taskType: "WORKFLOW_TASK",
        });
        return merged === pending;
      }),
    ).toEqual({ taskFree: true, result: true });
  });
});
