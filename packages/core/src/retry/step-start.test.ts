import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createCountingPool } from "../db/statement-counter.ts";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { createResultRecorder } from "../idempotency/recorder.ts";
import { createTaskQueue, type TaskQueue } from "../queue/task-queue.ts";
import { defineStep, type StepDefinition } from "../workflow/define-step.ts";
import { createAttemptLog } from "./attempt-log.ts";
import { createDeadLetterQueue } from "./dead-letters.ts";
import { createHeartbeatStore } from "./heartbeats.ts";
import { readStepStart } from "./step-start.ts";
import { createStepTaskProcessor } from "./step-task-processor.ts";

const QUEUE = "default/steps";

describe("readStepStart", () => {
  let database: IsolatedSchema;
  let namespaceId: string;
  let runId: string;
  let queue: TaskQueue;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    queue = createTaskQueue(database.pool);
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
      "insert into workflow_runs (namespace_id, workflow_type, traceparent) values ($1, 'ship-order', 'tp') returning id",
      [namespaceId],
    );
    runId = run.rows[0]?.id ?? "";
  });

  it("starts a fresh step at attempt 1 with no heartbeat", async () => {
    expect(await readStepStart(database.pool, runId, "charge")).toEqual({
      recorded: false,
      attempt: 1,
      heartbeat: undefined,
      traceparent: "tp",
    });
  });

  it("continues one past the last attempt the attempt log holds", async () => {
    const attempts = createAttemptLog(database.pool);
    for (const attempt of [1, 2]) {
      await attempts.recordFailure({
        runId,
        stepId: "charge",
        attempt,
        error: { name: "Error", message: "declined" },
        retryAt: null,
      });
    }

    const start = await readStepStart(database.pool, runId, "charge");

    expect(start.attempt).toBe(3);
    expect(start.attempt).toBe(await attempts.nextAttempt(runId, "charge"));
  });

  it("returns the heartbeat the heartbeat store returns", async () => {
    const heartbeats = createHeartbeatStore(database.pool);
    await heartbeats.record({
      runId,
      stepId: "charge",
      attempt: 2,
      details: { offset: 40 },
      recordedAt: new Date("2026-12-16T09:00:00.000Z"),
    });

    const start = await readStepStart(database.pool, runId, "charge");

    expect(start.heartbeat).toEqual(await heartbeats.read(runId, "charge"));
    expect(start.heartbeat?.details).toEqual({ offset: 40 });
  });

  async function processorOn(steps: Map<string, StepDefinition>) {
    const counting = createCountingPool(database.pool);
    const processor = createStepTaskProcessor({
      pool: counting.pool,
      queue: createTaskQueue(counting.pool),
      recorder: createResultRecorder(counting.pool),
      attempts: createAttemptLog(counting.pool),
      deadLetters: createDeadLetterQueue(counting.pool),
      lookup: (stepType) => steps.get(stepType),
    });
    await queue.enqueue({
      namespaceId,
      runId,
      queueName: QUEUE,
      taskType: "STEP_TASK",
      payload: { stepId: "charge", stepType: "charge", input: 1 },
    });
    const [task] = await queue.dequeue({ queueName: QUEUE, visibilityTimeoutMs: 30_000 });
    if (task === undefined) {
      throw new Error("no step task was visible");
    }
    counting.reset();
    return { counting, processor, task };
  }

  it("sends one statement before a step's handler runs", async () => {
    let beforeHandler: readonly string[] = [];
    const steps = new Map<string, StepDefinition>();
    const { counting, processor, task } = await processorOn(steps);
    steps.set(
      "charge",
      defineStep("charge", {
        handler: () => {
          beforeHandler = [...counting.statements];
          return 1;
        },
      }),
    );

    expect(await processor.process(task)).toEqual({ status: "completed", attempt: 1 });
    expect(beforeHandler).toHaveLength(1);
    expect(beforeHandler[0]).toContain("from read_step_start(");
  });

  it("acks a step with a recorded result after the one read, without running it", async () => {
    let calls = 0;
    const steps = new Map<string, StepDefinition>([
      [
        "charge",
        defineStep("charge", {
          handler: () => {
            calls += 1;
            return 1;
          },
        }),
      ],
    ]);
    const { counting, processor, task } = await processorOn(steps);
    await database.pool.query(
      "insert into step_results (run_id, step_id, attempt_key, result) values ($1, 'charge', 'attempt-1', '1')",
      [runId],
    );

    expect(await processor.process(task)).toEqual({ status: "already_recorded" });
    expect(calls).toBe(0);
    expect(counting.statements[0]).toContain("from read_step_start(");
    expect(counting.statements.filter((sql) => sql.includes("step_results"))).toEqual([]);
  });
});
