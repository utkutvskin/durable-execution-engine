import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createTaskQueue,
  defineStep,
  defineWorkflow,
  type LeasedTask,
  type Pool,
  type TaskQueue,
} from "@dee/core";
import { createRunService, type RunService } from "../../../api/src/index.ts";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { createEngineTaskHandler, type DecisionReport } from "./task-handler.ts";

const ONE_HOUR_MS = 3_600_000;
const POLL = { queueName: "default", visibilityTimeoutMs: 30_000 } as const;

type RacingWriter = () => Promise<void>;

function raceAfterHistoryRead(pool: Pool, armed: { writer?: RacingWriter }): Pool {
  return new Proxy(pool, {
    get(target, property): unknown {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") {
        return value;
      }
      const bound = (value as (...input: unknown[]) => unknown).bind(target);
      if (property !== "query") {
        return bound;
      }
      return async (...args: unknown[]) => {
        const result = await bound(...args);
        const writer = armed.writer;
        if (writer !== undefined && String(args[0]).includes("read_run_events")) {
          delete armed.writer;
          await writer();
        }
        return result;
      };
    },
  });
}

describe("a superseded workflow task", () => {
  let database: IsolatedSchema;
  let pool: Pool;
  let namespaceId: string;
  let service: RunService;
  let queue: TaskQueue;
  const now = new Date(Date.now() + 60_000);
  const clock = { now: () => now };
  const context = { signal: new AbortController().signal };

  const flaky = defineStep<Record<string, never>, string>("flaky", {
    handler: () => {
      throw new Error("downstream is down");
    },
    retry: {
      initialIntervalMs: ONE_HOUR_MS,
      maxIntervalMs: ONE_HOUR_MS,
      jitter: 0,
      maxAttempts: 5,
    },
  });
  const flow = defineWorkflow("signal-or-step", async (ctx) =>
    Promise.race([ctx.step<string>("flaky", {}), ctx.waitForSignal<string>("go")]),
  );

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    pool = database.pool;
    service = createRunService(pool, { queueName: "default", clock });
    queue = createTaskQueue(pool, { clock });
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
  });

  function handlerOver(handlerPool: Pool, reports: DecisionReport[] = []) {
    return createEngineTaskHandler({
      pool: handlerPool,
      queue,
      queueName: "default",
      workflows: [flow],
      steps: [flaky],
      clock,
      onDecision: (report) => {
        reports.push(report);
      },
    });
  }

  async function takeOne(taskType: LeasedTask["taskType"]): Promise<LeasedTask> {
    const leased = await queue.dequeue(POLL);
    const task = leased.find((entry) => entry.taskType === taskType);
    if (task === undefined) {
      throw new Error(
        `no ${taskType} was ready, got ${leased.map((entry) => entry.taskType).join(", ") || "nothing"}`,
      );
    }
    for (const other of leased.filter((entry) => entry !== task)) {
      await queue.nack(other.id, other.leaseToken, 0);
    }
    return task;
  }

  async function runUntilSignalRacesStepFailure(): Promise<{
    runId: string;
    reports: DecisionReport[];
  }> {
    const plain = handlerOver(pool);
    const started = await service.startRun(namespaceId, { workflowType: "signal-or-step" });
    const runId = started.run.runId;
    const first = await takeOne("WORKFLOW_TASK");
    await plain(first, context);
    await queue.ack(first.id, first.leaseToken);
    const stepTask = await takeOne("STEP_TASK");
    await service.signalRun(namespaceId, runId, "go", "signalled");
    const signalTask = await takeOne("WORKFLOW_TASK");
    const armed: { writer?: RacingWriter } = {
      writer: async () => {
        await plain(stepTask, context);
      },
    };
    const reports: DecisionReport[] = [];
    await handlerOver(raceAfterHistoryRead(pool, armed), reports)(signalTask, context);
    await queue.ack(signalTask.id, signalTask.leaseToken);
    return { runId, reports };
  }

  it.fails(
    "leaves a workflow task for the run when a step attempt fails while a signal is being decided",
    async () => {
      const { runId, reports } = await runUntilSignalRacesStepFailure();

      expect(reports.map((report) => report.outcome)).toEqual(["superseded"]);
      const retry = await pool.query<{ visible_at: Date }>(
        "select visible_at from tasks where run_id = $1 and task_type = 'STEP_TASK'",
        [runId],
      );
      expect(retry.rows[0]?.visible_at.getTime()).toBe(now.getTime() + ONE_HOUR_MS);
      const pending = await pool.query(
        "select 1 from tasks where run_id = $1 and task_type = 'WORKFLOW_TASK' and state = 'PENDING' and visible_at <= $2",
        [runId, now],
      );
      expect(pending.rowCount).toBe(1);
    },
  );

  it.fails("handles the signal on the next poll without moving the clock", async () => {
    const { runId } = await runUntilSignalRacesStepFailure();

    const next = await takeOne("WORKFLOW_TASK");
    await handlerOver(pool)(next, context);
    await queue.ack(next.id, next.leaseToken);

    const run = await pool.query<{ status: string; result: unknown }>(
      "select status, result from workflow_runs where id = $1",
      [runId],
    );
    expect(run.rows[0]).toEqual({ status: "COMPLETED", result: "signalled" });
  });
});
