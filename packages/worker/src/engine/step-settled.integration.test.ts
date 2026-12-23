import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { defineStep, type Pool } from "@dee/core";
import { createTaskQueue, type LeasedTask, type TaskQueue } from "@dee/core/internal";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { createEngineTaskHandler } from "./task-handler.ts";

describe("which step deliveries the engine marks settled", () => {
  let database: IsolatedSchema;
  let pool: Pool;
  let queue: TaskQueue;
  let runId: string;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    pool = database.pool;
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await pool.query("truncate namespaces cascade");
    const namespace = await pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    const namespaceId = namespace.rows[0]?.id ?? "";
    queue = createTaskQueue(pool);
    const run = await pool.query<{ id: string }>(
      "insert into workflow_runs (namespace_id, workflow_type, queue_name) values ($1, 'echo', 'default') returning id",
      [namespaceId],
    );
    runId = run.rows[0]?.id ?? "";
    await pool.query(
      `insert into run_events (run_id, sequence_number, event_type, payload, run_created_at)
       values ($1, 1, 'run_started', '{"type":"run_started","workflowType":"echo","input":{}}'::jsonb,
               (select created_at from workflow_runs where id = $1)),
              ($1, 2, 'step_scheduled',
               '{"type":"step_scheduled","stepId":"step-1","stepType":"echo","input":{}}'::jsonb,
               (select created_at from workflow_runs where id = $1))`,
      [runId],
    );
    await queue.enqueue({
      namespaceId,
      runId,
      queueName: "default",
      taskType: "STEP_TASK",
      payload: { stepId: "step-1", stepType: "echo", input: {} },
    });
  });

  function handler() {
    return createEngineTaskHandler({
      pool,
      queue,
      queueName: "default",
      workflows: [],
      steps: [defineStep<unknown, string>("echo", { handler: () => Promise.resolve("done") })],
    });
  }

  async function lease(): Promise<LeasedTask> {
    const [task] = await queue.dequeue({ queueName: "default", visibilityTimeoutMs: 30_000 });
    if (task === undefined) {
      throw new Error("the step task was not leased");
    }
    return task;
  }

  async function deliver(task: LeasedTask): Promise<number> {
    let marks = 0;
    await handler()(task, {
      signal: new AbortController().signal,
      markSettled: () => {
        marks += 1;
      },
    });
    return marks;
  }

  async function taskState(taskId: string): Promise<string | undefined> {
    const result = await pool.query<{ state: string }>("select state from tasks where id = $1", [
      taskId,
    ]);
    return result.rows[0]?.state;
  }

  it("marks a step delivery settled once record_step_result completed its task", async () => {
    const task = await lease();

    expect(await deliver(task)).toBe(1);
    expect(await taskState(task.id)).toBe("COMPLETED");
  });

  it("does not mark a delivery settled whose lease another delivery took", async () => {
    const task = await lease();
    await pool.query("update tasks set lease_token = gen_random_uuid() where id = $1", [task.id]);

    expect(await deliver(task)).toBe(0);
    expect(await taskState(task.id)).toBe("LEASED");
    expect(await queue.ack(task.id, task.leaseToken)).toBe(false);
  });
});
