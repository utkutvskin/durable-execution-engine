import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { defineStep, type Pool } from "@dee/core";
import { createTaskQueue, type TaskQueue } from "@dee/core/internal";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { createDeferred, createVirtualTime, waitFor, type VirtualTime } from "../test-support.ts";
import { ZombieAttemptError } from "../errors.ts";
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

  it("runs a step that is still running after the shutdown timeout exactly once", async () => {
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
  });

  it("does not start the retry of a timed-out step while the timed-out attempt still runs", async () => {
    const overlap = { active: 0, maxActive: 0, attempts: 0 };
    const firstAttemptGivesUp = createDeferred();
    const definition = defineStep<unknown, string>("charge", {
      timeoutMs: 1000,
      retry: {
        initialIntervalMs: 100,
        backoffCoefficient: 1,
        maxIntervalMs: 100,
        maxAttempts: 3,
        jitter: 0,
        nonRetryableErrorNames: [],
      },
      handler: async (_input, { attempt }) => {
        overlap.attempts += 1;
        overlap.active += 1;
        overlap.maxActive = Math.max(overlap.maxActive, overlap.active);
        try {
          if (attempt === 1) {
            await firstAttemptGivesUp.promise;
            throw new Error("gave up after its timeout");
          }
          return "charged";
        } finally {
          overlap.active -= 1;
        }
      },
    });
    const counting = countingPolls();
    const worker = createWorker({
      queue: counting.queue,
      queueName: "default",
      handler: createEngineTaskHandler({
        pool,
        queue,
        queueName: "default",
        workflows: [],
        steps: [definition],
        clock: time.clock,
        stepTimers: time.timers,
      }),
      taskTypes: ["STEP_TASK"],
      concurrency: 2,
      pollIntervalMs: 100,
      maxPollIntervalMs: 100,
      visibilityTimeoutMs: 30_000,
      heartbeatIntervalMs: 10_000,
      timers: time.timers,
      clock: time.clock,
    });
    worker.start();
    await waitFor(() => overlap.attempts === 1);

    const tick = async (): Promise<void> => {
      const before = counting.polls();
      time.advance(100);
      await waitFor(() => counting.polls() > before);
    };
    for (let elapsed = 0; elapsed < 3000; elapsed += 100) {
      await tick();
    }
    firstAttemptGivesUp.resolve();
    await waitFor(async () => {
      const results = await pool.query("select 1 from step_results where run_id = $1", [runId]);
      if (results.rowCount === 1) {
        return true;
      }
      await tick();
      return false;
    });
    await worker.stop();

    expect(overlap.attempts).toBe(2);
    expect(overlap.maxActive).toBe(1);
    const attempts = await pool.query<{ attempt: number }>(
      "select attempt from step_attempts where run_id = $1 order by attempt",
      [runId],
    );
    expect(attempts.rows).toEqual([{ attempt: 1 }]);
  });

  it("rejects the result of an attempt that lost its lease and records the one of the delivery that holds it", async () => {
    const answers = ["from the lost lease", "from the current lease"];
    const lostLeaseReturns = createDeferred();
    const definition = defineStep<unknown, string>("charge", {
      handler: async () => {
        const answer = answers.shift() ?? "unexpected";
        if (answer === "from the lost lease") {
          await lostLeaseReturns.promise;
        }
        return answer;
      },
    });
    const errors: unknown[] = [];
    const losing = engineWorker(definition, {
      abortGraceMs: 1000,
      onError: (error) => errors.push(error),
    });
    losing.start();
    await waitFor(() => answers.length === 1);
    await pool.query(
      `update tasks set visible_at = $1, lease_extended_until = null
       where task_type = 'STEP_TASK' and state = 'LEASED'`,
      [time.clock.now()],
    );
    const [current] = await queue.dequeue({
      queueName: "default",
      visibilityTimeoutMs: 30_000,
      taskTypes: ["STEP_TASK"],
    });
    time.advance(10_000);
    await waitFor(() => time.pendingDelays().includes(1000));
    time.advance(1000);
    expect(
      errors.filter((error) => error instanceof ZombieAttemptError).map((error) => error.taskId),
    ).toEqual([current?.id]);

    lostLeaseReturns.resolve();
    await waitFor(() => losing.activeCount === 0);
    const handler = createEngineTaskHandler({
      pool,
      queue,
      queueName: "default",
      workflows: [],
      steps: [definition],
      clock: time.clock,
    });
    if (current === undefined) {
      throw new Error("no step task was leased");
    }
    await handler(current, { signal: new AbortController().signal });
    await losing.stop();

    const results = await pool.query<{ result: unknown }>(
      "select result from step_results where run_id = $1",
      [runId],
    );
    expect(results.rows).toEqual([{ result: "from the current lease" }]);
    const history = await pool.query<{ event_type: string }>(
      "select event_type from run_events where run_id = $1 order by sequence_number",
      [runId],
    );
    expect(history.rows.map((row) => row.event_type)).toEqual([
      "run_started",
      "step_scheduled",
      "step_completed",
    ]);
  });
});
