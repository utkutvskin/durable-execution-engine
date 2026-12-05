import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTaskQueue, defineStep, type Pool, type TaskQueue } from "@dee/core";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { createDeferred, createVirtualTime, waitFor, type VirtualTime } from "../test-support.ts";
import { createWorker, type Worker } from "../worker.ts";
import { createEngineTaskHandler } from "./task-handler.ts";

describe("a long step during a deploy", () => {
  let database: IsolatedSchema;
  let pool: Pool;
  let namespaceId: string;
  let time: VirtualTime;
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
    namespaceId = namespace.rows[0]?.id ?? "";
    time = createVirtualTime(new Date(Date.now() + 3_600_000));
    queue = createTaskQueue(pool, { clock: time.clock });
    const run = await pool.query<{ id: string }>(
      "insert into workflow_runs (namespace_id, workflow_type, queue_name) values ($1, 'charge', 'default') returning id",
      [namespaceId],
    );
    runId = run.rows[0]?.id ?? "";
    await pool.query(
      `insert into run_events (run_id, sequence_number, event_type, payload, run_created_at)
       values ($1, 1, 'run_started', '{"type":"run_started","workflowType":"charge","input":{}}'::jsonb,
               (select created_at from workflow_runs where id = $1)),
              ($1, 2, 'step_scheduled',
               '{"type":"step_scheduled","stepId":"step-1","stepType":"charge","input":{}}'::jsonb,
               (select created_at from workflow_runs where id = $1))`,
      [runId],
    );
    await queue.enqueue({
      namespaceId,
      runId,
      queueName: "default",
      taskType: "STEP_TASK",
      payload: { stepId: "step-1", stepType: "charge", input: {} },
    });
  });

  function chargeStep() {
    const counts = { started: 0, charged: 0 };
    const tenSecondsLater = createDeferred();
    const definition = defineStep<unknown, string>("charge", {
      handler: async () => {
        counts.started += 1;
        await tenSecondsLater.promise;
        counts.charged += 1;
        return "charged";
      },
    });
    return { counts, tenSecondsLater, definition };
  }

  function engineWorker(
    definition: ReturnType<typeof chargeStep>["definition"],
    overrides: Partial<Parameters<typeof createWorker>[0]> = {},
  ): Worker {
    return createWorker({
      queue,
      queueName: "default",
      handler: createEngineTaskHandler({
        pool,
        queue,
        queueName: "default",
        workflows: [],
        steps: [definition],
        clock: time.clock,
      }),
      taskTypes: ["STEP_TASK"],
      visibilityTimeoutMs: 30_000,
      heartbeatIntervalMs: 10_000,
      timers: time.timers,
      clock: time.clock,
      ...overrides,
    });
  }

  function countingPolls(): { queue: TaskQueue; polls(): number } {
    let polls = 0;
    return {
      queue: {
        ...queue,
        dequeue: async (options) => {
          const tasks = await queue.dequeue(options);
          polls += 1;
          return tasks;
        },
      },
      polls: () => polls,
    };
  }

  it.fails(
    "runs a step that is still running after the shutdown timeout exactly once",
    async () => {
      const { counts, tenSecondsLater, definition } = chargeStep();
      const leaving = engineWorker(definition, { shutdownTimeoutMs: 2000, abortGraceMs: 1000 });
      const counting = countingPolls();
      const staying = engineWorker(definition, {
        queue: counting.queue,
        concurrency: 2,
        pollIntervalMs: 1000,
        maxPollIntervalMs: 1000,
      });
      leaving.start();
      await waitFor(() => counts.started === 1);
      staying.start();
      await waitFor(() => counting.polls() === 1);

      const stopped = leaving.stop();
      await waitFor(() => time.pendingDelays().includes(2000));
      time.advance(2000);
      await waitFor(() => time.pendingDelays().includes(1000) && counting.polls() >= 2);
      time.advance(1000);
      expect(await stopped).toEqual({ completed: 0, dropped: 1 });

      const tick = async (): Promise<void> => {
        const before = counting.polls();
        time.advance(1000);
        await waitFor(() => counting.polls() > before);
      };
      for (let second = 3; second < 10; second += 1) {
        await tick();
      }
      tenSecondsLater.resolve();
      await waitFor(async () => {
        const task = await pool.query<{ state: string }>(
          "select state from tasks where task_type = 'STEP_TASK'",
        );
        return task.rows[0]?.state === "COMPLETED" || counts.started > 1;
      });
      for (let second = 10; second < 45; second += 1) {
        await tick();
      }
      await staying.stop();

      expect(counts).toEqual({ started: 1, charged: 1 });
      const results = await pool.query<{ result: unknown }>(
        "select result from step_results where run_id = $1",
        [runId],
      );
      expect(results.rows).toEqual([{ result: "charged" }]);
    },
  );
});
