import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { defineStep, defineWorkflow, type Pool } from "@dee/core";
import { createTaskQueue, type LeasedTask, type TaskQueue } from "@dee/core/internal";
import { createRunService, type RunService } from "../../../api/src/internal.ts";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { createEngineTaskHandler, type DecisionReport } from "./task-handler.ts";

const ONE_HOUR_MS = 3_600_000;
const POLL = { queueName: "default", visibilityTimeoutMs: 30_000 } as const;

interface RacingWriter {
  readonly sql: string;
  readonly when: "before" | "after";
  readonly write: () => Promise<void>;
}

function raceOn(pool: Pool, writers: RacingWriter[]): Pool {
  async function fire(when: RacingWriter["when"], sql: string): Promise<void> {
    const next = writers[0];
    if (next?.when === when && sql.includes(next.sql)) {
      writers.shift();
      await next.write();
    }
  }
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
        await fire("before", String(args[0]));
        const result = await bound(...args);
        await fire("after", String(args[0]));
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

  async function startWithOpenStep(): Promise<{ runId: string; stepTask: LeasedTask }> {
    const started = await service.startRun(namespaceId, { workflowType: "signal-or-step" });
    const first = await takeOne("WORKFLOW_TASK");
    await handlerOver(pool)(first, context);
    await queue.ack(first.id, first.leaseToken);
    return { runId: started.run.runId, stepTask: await takeOne("STEP_TASK") };
  }

  function failAttemptOf(stepTask: LeasedTask): RacingWriter {
    return {
      sql: "read_run_events",
      when: "after",
      write: async () => {
        await handlerOver(pool)(stepTask, context);
      },
    };
  }

  async function decideRacing(writers: RacingWriter[]): Promise<DecisionReport[]> {
    const task = await takeOne("WORKFLOW_TASK");
    const reports: DecisionReport[] = [];
    await handlerOver(raceOn(pool, writers), reports)(task, context);
    await queue.ack(task.id, task.leaseToken);
    expect(writers).toEqual([]);
    return reports;
  }

  async function decideNext(): Promise<void> {
    const next = await takeOne("WORKFLOW_TASK");
    await handlerOver(pool)(next, context);
    await queue.ack(next.id, next.leaseToken);
  }

  async function pendingWorkflowTasks(runId: string): Promise<number> {
    const pending = await pool.query(
      "select 1 from tasks where run_id = $1 and task_type = 'WORKFLOW_TASK' and state = 'PENDING' and visible_at <= $2",
      [runId, now],
    );
    return pending.rowCount ?? 0;
  }

  async function runRow(runId: string): Promise<{ status: string; result: unknown } | undefined> {
    const run = await pool.query<{ status: string; result: unknown }>(
      "select status, result from workflow_runs where id = $1",
      [runId],
    );
    return run.rows[0];
  }

  async function runUntilSignalRacesStepFailure(): Promise<{
    runId: string;
    reports: DecisionReport[];
  }> {
    const { runId, stepTask } = await startWithOpenStep();
    await service.signalRun(namespaceId, runId, "go", "signalled");
    const reports = await decideRacing([failAttemptOf(stepTask)]);
    return { runId, reports };
  }

  it("leaves a workflow task for the run when a step attempt fails while a signal is being decided", async () => {
    const { runId, reports } = await runUntilSignalRacesStepFailure();

    expect(reports.map((report) => report.outcome)).toEqual(["superseded"]);
    const retry = await pool.query<{ visible_at: Date }>(
      "select visible_at from tasks where run_id = $1 and task_type = 'STEP_TASK'",
      [runId],
    );
    expect(retry.rows[0]?.visible_at.getTime()).toBe(now.getTime() + ONE_HOUR_MS);
    expect(await pendingWorkflowTasks(runId)).toBe(1);
  });

  it("handles the signal on the next poll without moving the clock", async () => {
    const { runId } = await runUntilSignalRacesStepFailure();

    await decideNext();

    expect(await runRow(runId)).toEqual({ status: "COMPLETED", result: "signalled" });
  });

  it("handles a cancellation whose decision a failed step attempt superseded", async () => {
    const { runId, stepTask } = await startWithOpenStep();
    await service.cancelRun(namespaceId, runId, "no longer needed");

    const reports = await decideRacing([failAttemptOf(stepTask)]);
    await decideNext();

    expect(reports.map((report) => report.outcome)).toEqual(["superseded"]);
    expect((await runRow(runId))?.status).toBe("CANCELLED");
  });

  it("leaves no workflow task behind when the run closes before the superseded task is handed over", async () => {
    const { runId, stepTask } = await startWithOpenStep();
    await service.signalRun(namespaceId, runId, "go", "signalled");

    const reports = await decideRacing([
      failAttemptOf(stepTask),
      {
        sql: "from workflow_runs where id",
        when: "before",
        write: async () => {
          await service.terminateRun(namespaceId, runId, "operator");
        },
      },
    ]);

    expect(reports.map((report) => report.outcome)).toEqual(["superseded"]);
    expect((await runRow(runId))?.status).toBe("TERMINATED");
    expect(await pendingWorkflowTasks(runId)).toBe(0);
  });

  it("merges the handed over task with a workflow task the run already has pending", async () => {
    const { runId, stepTask } = await startWithOpenStep();
    await service.signalRun(namespaceId, runId, "go", "first");

    await decideRacing([
      failAttemptOf(stepTask),
      {
        sql: "from workflow_runs where id",
        when: "before",
        write: async () => {
          await service.signalRun(namespaceId, runId, "go", "second");
        },
      },
    ]);

    expect(await pendingWorkflowTasks(runId)).toBe(1);
    await decideNext();
    expect(await runRow(runId)).toEqual({ status: "COMPLETED", result: "first" });
    expect(await pendingWorkflowTasks(runId)).toBe(0);
  });
});
