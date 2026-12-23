import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { defineStep, defineWorkflow, type Pool } from "@dee/core";
import {
  createJanitor,
  createPostgresEventStore,
  createTaskQueue,
  type LeasedTask,
  type TaskQueue,
} from "@dee/core/internal";
import { createRunService, type RunService } from "../../../api/src/internal.ts";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { startEngine } from "./runtime.ts";
import { createEngineTaskHandler } from "./task-handler.ts";
import { waitFor } from "../test-support.ts";

const POLL = { queueName: "default", visibilityTimeoutMs: 30_000 } as const;
const OLD_MARKER_WRITE = /^update workflow_runs\s+set waiting_on/;

function crashingAt(pool: Pool, statement: RegExp): { pool: Pool; crashed: () => boolean } {
  let crashed = false;
  const proxy = new Proxy(pool, {
    get(target, property): unknown {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") {
        return value;
      }
      const bound = (value as (...input: unknown[]) => unknown).bind(target);
      if (property !== "query") {
        return bound;
      }
      return (...args: unknown[]) => {
        if (crashed || statement.test(String(args[0]))) {
          crashed = true;
          return Promise.reject(new Error("the worker process died"));
        }
        return bound(...args);
      };
    },
  });
  return { pool: proxy, crashed: () => crashed };
}

describe("the waiting marker of a decision", () => {
  let database: IsolatedSchema;
  let pool: Pool;
  let namespaceId: string;
  let service: RunService;
  let queue: TaskQueue;
  const now = new Date(Date.now() + 60_000);
  const clock = { now: () => now };
  const later = { now: () => new Date(now.getTime() + 600_000) };
  const context = { signal: new AbortController().signal };

  const ship = defineStep<string, string>("ship", {
    handler: (order) => Promise.resolve(`shipped ${order}`),
  });
  const flow = defineWorkflow("approve-then-ship", async (ctx) => {
    const order = await ctx.waitForSignal<string>("approved");
    return ctx.step<string>("ship", order);
  });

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

  function handlerOver(handlerPool: Pool, handlerQueue: TaskQueue = queue) {
    return createEngineTaskHandler({
      pool: handlerPool,
      queue: handlerQueue,
      queueName: "default",
      workflows: [flow],
      steps: [ship],
      clock,
    });
  }

  async function takeOne(taskType: LeasedTask["taskType"], from: TaskQueue): Promise<LeasedTask> {
    const leased = await from.dequeue({ ...POLL, taskTypes: [taskType] });
    const task = leased.find((entry) => entry.taskType === taskType);
    if (task === undefined) {
      throw new Error(
        `no ${taskType} was ready, got ${leased.map((entry) => entry.taskType).join(", ") || "nothing"}`,
      );
    }
    for (const other of leased.filter((entry) => entry !== task)) {
      await from.nack(other.id, other.leaseToken, 0);
    }
    return task;
  }

  async function decide(taskType: LeasedTask["taskType"], from: TaskQueue = queue): Promise<void> {
    const task = await takeOne(taskType, from);
    await handlerOver(pool, from)(task, context);
    await from.ack(task.id, task.leaseToken);
  }

  async function waitingOn(runId: string): Promise<string | null | undefined> {
    const result = await pool.query<{ waiting_on: string | null }>(
      "select waiting_on from workflow_runs where id = $1",
      [runId],
    );
    return result.rows[0]?.waiting_on;
  }

  async function startWaitingRun(): Promise<string> {
    const started = await service.startRun(namespaceId, { workflowType: "approve-then-ship" });
    await decide("WORKFLOW_TASK");
    expect(await waitingOn(started.run.runId)).toBe("external");
    return started.run.runId;
  }

  async function decideSignalAndCrash(runId: string): Promise<void> {
    await service.signalRun(namespaceId, runId, "approved", "o-1");
    const task = await takeOne("WORKFLOW_TASK", queue);
    const crashing = crashingAt(pool, OLD_MARKER_WRITE);
    await handlerOver(crashing.pool)(task, context).catch(() => undefined);
    const janitor = createJanitor(pool, { clock: later });
    await janitor.reclaimOrphanedLeases();
    const laterQueue = createTaskQueue(pool, { clock: later });
    await decide("WORKFLOW_TASK", laterQueue);
    await pool.query("delete from tasks where run_id = $1 and task_type = 'STEP_TASK'", [runId]);
  }

  it("recovers a run whose worker died between the decision commit and the old marker write", async () => {
    const runId = await startWaitingRun();
    await decideSignalAndCrash(runId);

    const janitor = createJanitor(pool, { clock: later });
    const recovered = await janitor.recoverStalledRuns({ queueName: "default", graceMs: 1_000 });

    expect(recovered.map((run) => run.runId)).toEqual([runId]);
  });

  it("completes the recovered run", async () => {
    const runId = await startWaitingRun();
    await decideSignalAndCrash(runId);
    await createJanitor(pool, { clock: later }).recoverStalledRuns({
      queueName: "default",
      graceMs: 1_000,
    });
    const laterQueue = createTaskQueue(pool, { clock: later });

    await decide("WORKFLOW_TASK", laterQueue);
    await decide("STEP_TASK", laterQueue);
    await decide("WORKFLOW_TASK", laterQueue);

    const run = await pool.query<{ status: string; result: unknown }>(
      "select status, result from workflow_runs where id = $1",
      [runId],
    );
    expect(run.rows[0]).toEqual({ status: "COMPLETED", result: "shipped o-1" });
  });

  it("clears the marker in the decision itself, with no statement after the commit", async () => {
    const runId = await startWaitingRun();
    await service.signalRun(namespaceId, runId, "approved", "o-1");
    const task = await takeOne("WORKFLOW_TASK", queue);
    const watched = crashingAt(pool, OLD_MARKER_WRITE);

    await handlerOver(watched.pool)(task, context);

    expect(watched.crashed()).toBe(false);
    expect(await waitingOn(runId)).toBeNull();
  });

  it("marks a run waiting on a signal again in the decision that waits", async () => {
    const runId = await startWaitingRun();
    await pool.query("update workflow_runs set waiting_on = null where id = $1", [runId]);
    await service.signalRun(namespaceId, runId, "unrelated", null);
    const task = await takeOne("WORKFLOW_TASK", queue);
    const watched = crashingAt(pool, OLD_MARKER_WRITE);

    await handlerOver(watched.pool)(task, context);

    expect(watched.crashed()).toBe(false);
    expect(await waitingOn(runId)).toBe("external");
  });
  it("heals a waiting run whose signal lost its workflow task while the engine runs", async () => {
    const engine = startEngine({
      pool,
      workflows: [flow],
      steps: [ship],
      pollIntervalMs: 10,
      loopIntervalMs: 20,
      stalledRunGraceMs: 100,
      waitingRunSweepEvery: 1,
    });
    try {
      const realService = createRunService(pool, { queueName: engine.queueName });
      const started = await realService.startRun(namespaceId, {
        workflowType: "approve-then-ship",
      });
      const runId = started.run.runId;
      await waitFor(async () => (await waitingOn(runId)) === "external");
      const store = createPostgresEventStore(pool);
      const history = await store.read(runId);
      await store.append(runId, history.at(-1)?.sequenceNumber ?? 0, [
        { type: "signal_received", signalName: "approved", payload: "o-2" },
      ]);

      await expect
        .poll(async () => {
          const run = await pool.query<{ status: string; result: unknown }>(
            "select status, result from workflow_runs where id = $1",
            [runId],
          );
          return run.rows[0];
        })
        .toEqual({ status: "COMPLETED", result: "shipped o-2" });
    } finally {
      await engine.stop();
    }
  });
});
