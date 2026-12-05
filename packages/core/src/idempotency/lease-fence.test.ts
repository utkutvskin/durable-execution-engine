import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { jsonCodec } from "../event-store/codec.ts";
import { createPostgresEventStore } from "../event-store/event-store.ts";
import { createTaskQueue, type LeasedTask, type TaskQueue } from "../queue/task-queue.ts";
import { insertRunOnClient } from "../run/insert-run.ts";
import { createResultRecorder, type ResultRecorder } from "./recorder.ts";

describe("step results fenced by the lease", () => {
  let database: IsolatedSchema;
  let queue: TaskQueue;
  let recorder: ResultRecorder;
  let namespaceId: string;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    queue = createTaskQueue(database.pool);
    recorder = createResultRecorder(database.pool);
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

  async function createRun(): Promise<string> {
    const client = await database.pool.connect();
    try {
      const runId = await insertRunOnClient(client, jsonCodec, {
        namespaceId,
        workflowType: "ship-order",
        input: {},
        queueName: "default",
      });
      await client.query("update tasks set state = 'COMPLETED' where run_id = $1", [runId]);
      return runId ?? "";
    } finally {
      client.release();
    }
  }

  async function leaseStepTask(runId: string): Promise<LeasedTask> {
    await queue.enqueue({ namespaceId, runId, queueName: "steps", taskType: "STEP_TASK" });
    return leaseAgain();
  }

  async function leaseAgain(): Promise<LeasedTask> {
    const [task] = await queue.dequeue({ queueName: "steps", visibilityTimeoutMs: 30_000 });
    if (task === undefined) {
      throw new Error("no step task was leased");
    }
    return task;
  }

  async function expireLeases(): Promise<void> {
    await database.pool.query(
      `update tasks set visible_at = now() - interval '1 second', lease_extended_until = null
       where state = 'LEASED'`,
    );
  }

  function charge(attempt: number, result: unknown) {
    return {
      result: {
        stepId: "charge-card",
        attemptKey: `attempt-${String(attempt)}`,
        outcome: { status: "completed" as const, result },
      },
      followUpQueue: "default",
      followUpPayload: { reason: "step_completed" },
    };
  }

  async function workflowTasks(runId: string): Promise<number> {
    const result = await database.pool.query(
      "select 1 from tasks where run_id = $1 and task_type = 'WORKFLOW_TASK' and state = 'PENDING'",
      [runId],
    );
    return result.rowCount ?? 0;
  }

  it.fails("rejects a result reported by a lease another consumer took over", async () => {
    const runId = await createRun();
    const lost = await leaseStepTask(runId);
    await expireLeases();
    const current = await leaseAgain();

    const late = await recorder.completeStepTask(lost, charge(1, "from the lost lease"));

    expect(late).toEqual({ recorded: false, outcome: undefined, acked: false });
    const results = await database.pool.query("select 1 from step_results where run_id = $1", [
      runId,
    ]);
    expect(results.rowCount).toBe(0);
    const history = await createPostgresEventStore(database.pool).read(runId);
    expect(history.map((entry) => entry.event.type)).toEqual(["run_started"]);
    expect(current.leaseToken).not.toBe(lost.leaseToken);
  });

  it.fails(
    "records the result of the attempt that holds the lease after a lost one was rejected",
    async () => {
      const runId = await createRun();
      const lost = await leaseStepTask(runId);
      await expireLeases();
      const current = await leaseAgain();
      await recorder.completeStepTask(lost, charge(1, "from the lost lease"));

      const winner = await recorder.completeStepTask(current, charge(2, "from the current lease"));

      expect(winner).toEqual({
        recorded: true,
        outcome: { status: "completed", result: "from the current lease" },
        acked: true,
      });
      const results = await database.pool.query<{ attempt_key: string; result: unknown }>(
        "select attempt_key, result from step_results where run_id = $1",
        [runId],
      );
      expect(results.rows).toEqual([
        { attempt_key: "attempt-2", result: "from the current lease" },
      ]);
    },
  );

  it.fails("enqueues no follow-up workflow task for a lost lease", async () => {
    const runId = await createRun();
    const lost = await leaseStepTask(runId);
    await expireLeases();
    await leaseAgain();

    await recorder.completeStepTask(lost, charge(1, "late"));

    expect(await workflowTasks(runId)).toBe(0);
  });

  it.fails("does not settle a lost lease of a step whose result is already recorded", async () => {
    const runId = await createRun();
    const lost = await leaseStepTask(runId);
    await expireLeases();
    const current = await leaseAgain();
    await recorder.recordStepResult({ runId, ...charge(1, "first").result });

    const late = await recorder.completeStepTask(lost, { followUpQueue: "default" });

    expect(late).toEqual({ recorded: false, outcome: undefined, acked: false });
    expect(await workflowTasks(runId)).toBe(0);
    const task = await database.pool.query<{ state: string; lease_token: string }>(
      "select state, lease_token from tasks where id = $1",
      [current.id],
    );
    expect(task.rows).toEqual([{ state: "LEASED", lease_token: current.leaseToken }]);
  });

  it("accepts a result from an expired lease nobody has taken over", async () => {
    const runId = await createRun();
    const task = await leaseStepTask(runId);
    await expireLeases();

    const late = await recorder.completeStepTask(task, charge(1, "still the only attempt"));

    expect(late).toEqual({
      recorded: true,
      outcome: { status: "completed", result: "still the only attempt" },
      acked: true,
    });
    expect(await workflowTasks(runId)).toBe(1);
  });
});
