import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { defineStep, defineWorkflow, type Pool } from "@dee/core";
import { createRunService, type RunService } from "../../../api/src/internal.ts";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { createShiftableClock, type ShiftableClock } from "../chaos/world.ts";
import { startEngine, type Engine, type EngineOptions } from "./runtime.ts";

const HOUR_MS = 3_600_000;

describe("an engine driven by hand", () => {
  let database: IsolatedSchema;
  let pool: Pool;
  let service: RunService;
  let clock: ShiftableClock;
  let namespaceId: string;
  const engines: Engine[] = [];
  const errors: unknown[] = [];

  const double = defineStep<number, number>("double", { handler: (value) => value * 2 });
  const doubler = defineWorkflow<number, number>("doubler", (ctx, value) =>
    ctx.step(double, value),
  );
  const napper = defineWorkflow<number, number>("napper", async (ctx, value) => {
    await ctx.sleep(60_000);
    return value + 1;
  });

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    pool = database.pool;
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await pool.query("truncate namespaces cascade");
    const created = await pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    namespaceId = created.rows[0]?.id ?? "";
    clock = createShiftableClock();
    service = createRunService(pool, { queueName: "default", clock });
    errors.length = 0;
  });

  afterEach(async () => {
    for (const engine of engines.splice(0)) {
      await engine.stop();
    }
  });

  function boot(options: Partial<Omit<EngineOptions, "pool" | "onError" | "clock">> = {}): Engine {
    const engine = startEngine({
      pool,
      clock,
      workflows: [doubler, napper],
      steps: [double],
      manual: true,
      leaderElection: false,
      stickyRouting: false,
      partitions: false,
      ...options,
      onError: (error) => {
        errors.push(error);
      },
    });
    engines.push(engine);
    return engine;
  }

  async function start(workflowType: string, input: number): Promise<string> {
    return (await service.startRun(namespaceId, { workflowType, input })).run.runId;
  }

  async function status(runId: string): Promise<string | undefined> {
    const result = await pool.query<{ status: string }>(
      "select status from workflow_runs where id = $1",
      [runId],
    );
    return result.rows[0]?.status;
  }

  it("runs a decision and then its step on one poll, and closes the run on the next", async () => {
    const engine = boot();
    const runId = await start("doubler", 21);

    await expect(engine.poll()).resolves.toBe(2);
    expect(await status(runId)).toBe("RUNNING");
    await expect(engine.poll()).resolves.toBe(1);
    expect(await status(runId)).toBe("COMPLETED");
    await expect(engine.poll()).resolves.toBe(0);

    const result = await pool.query<{ result: number }>(
      "select result from workflow_runs where id = $1",
      [runId],
    );
    expect(result.rows[0]?.result).toBe(42);
    expect(errors).toEqual([]);
  });

  it("fires a due timer only on a timer tick", async () => {
    const engine = boot();
    const runId = await start("napper", 1);
    await expect(engine.poll()).resolves.toBe(1);

    clock.shift(60_000);
    await expect(engine.poll()).resolves.toBe(0);
    expect(await status(runId)).toBe("RUNNING");

    await expect(engine.tick("timer")).resolves.toBe(true);
    await expect(engine.poll()).resolves.toBe(1);
    expect(await status(runId)).toBe("COMPLETED");
    expect(errors).toEqual([]);
  });

  it("moves completed tasks to the history on a retention tick", async () => {
    const engine = boot({ retention: { finishedTaskGraceMs: 0 } });
    const runId = await start("doubler", 3);
    await engine.poll();
    await engine.poll();
    expect(await status(runId)).toBe("COMPLETED");

    clock.shift(HOUR_MS);
    await expect(engine.tick("retention")).resolves.toBe(true);

    const history = await pool.query<{ count: string }>(
      "select count(*) from task_history where run_id = $1",
      [runId],
    );
    expect(Number(history.rows[0]?.count)).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });

  it("ticks no loop that is turned off, that another engine leads, or after a stop", async () => {
    const engine = boot({ retention: false });

    await expect(engine.tick("compactor")).resolves.toBe(false);
    await expect(engine.tick("retention")).resolves.toBe(false);
    await expect(engine.tick("partitions")).resolves.toBe(false);
    await expect(engine.tick("heartbeat")).resolves.toBe(false);
    await expect(engine.tick("janitor")).resolves.toBe(true);

    await engine.stop();
    await expect(engine.tick("janitor")).resolves.toBe(false);
    await expect(engine.poll()).resolves.toBe(0);
  });

  it("ticks the leader loops only on the elected engine", async () => {
    const leader = boot({ leaderElection: true, leaderLeaseMs: HOUR_MS });
    for (let attempt = 0; attempt < 500 && !leader.isLeader; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    expect(leader.isLeader).toBe(true);
    const follower = boot({ leaderElection: true, leaderLeaseMs: HOUR_MS });

    await expect(leader.tick("timer")).resolves.toBe(true);
    await expect(follower.tick("timer")).resolves.toBe(false);
    await expect(follower.tick("schedule")).resolves.toBe(false);
    expect(follower.isLeader).toBe(false);
  });
});
