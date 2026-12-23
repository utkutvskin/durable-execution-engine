import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { defineWorkflow, type ClockSource, type Pool } from "@dee/core";
import { createRunService, type RunService } from "../../../api/src/internal.ts";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { startEngine, type Engine } from "./runtime.ts";

const SKEW_MS = 10 * 60_000;
const NAP_MS = 1500;

describe("an engine whose host clock is 10 minutes off", () => {
  let database: IsolatedSchema;
  let pool: Pool;
  let service: RunService;
  let namespaceId: string;
  const engines: Engine[] = [];
  const errors: unknown[] = [];

  const napper = defineWorkflow<number, number>("napper", async (ctx, value) => {
    await ctx.sleep(NAP_MS);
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
    service = createRunService(pool, { queueName: "default" });
    errors.length = 0;
  });

  afterEach(async () => {
    for (const engine of engines.splice(0)) {
      await engine.stop();
    }
  });

  function hostClockOffsetBy(offsetMs: number): ClockSource {
    return { now: () => new Date(Date.now() + offsetMs) };
  }

  function boot(hostClock: ClockSource): Engine {
    const engine = startEngine({
      pool,
      hostClock,
      workflows: [napper],
      steps: [],
      manual: true,
      leaderElection: false,
      stickyRouting: false,
      partitions: false,
      onError: (error) => {
        errors.push(error);
      },
    });
    engines.push(engine);
    return engine;
  }

  async function status(runId: string): Promise<string | undefined> {
    const result = await pool.query<{ status: string }>(
      "select status from workflow_runs where id = $1",
      [runId],
    );
    return result.rows[0]?.status;
  }

  async function timerDelayMs(runId: string): Promise<number> {
    const result = await pool.query<{ delay_ms: string }>(
      `select extract(epoch from (fire_at - created_at)) * 1000 as delay_ms
       from timers where run_id = $1`,
      [runId],
    );
    return Number(result.rows[0]?.delay_ms);
  }

  async function untilDatabasePasses(runId: string): Promise<void> {
    for (;;) {
      const result = await pool.query<{ due: boolean }>(
        "select fire_at <= now() as due from timers where run_id = $1",
        [runId],
      );
      if (result.rows[0]?.due === true) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async function sleepOnce(offsetMs: number): Promise<{ engine: Engine; runId: string }> {
    const engine = boot(hostClockOffsetBy(offsetMs));
    const runId = (await service.startRun(namespaceId, { workflowType: "napper", input: 1 })).run
      .runId;
    await expect(engine.poll()).resolves.toBe(1);
    return { engine, runId };
  }

  async function expectFiredOnTime(engine: Engine, runId: string): Promise<void> {
    await engine.tick("timer");
    await engine.poll();
    expect(await status(runId)).toBe("RUNNING");

    await untilDatabasePasses(runId);
    await engine.tick("timer");
    await expect(engine.poll()).resolves.toBe(1);
    expect(await status(runId)).toBe("COMPLETED");
    expect(errors).toEqual([]);
  }

  it("fires a timer on time when the worker clock runs 10 minutes fast", async () => {
    const { engine, runId } = await sleepOnce(SKEW_MS);

    expect(NAP_MS - (await timerDelayMs(runId))).toBeLessThan(1);
    await expectFiredOnTime(engine, runId);
  });

  it("does not fire a timer early when the worker clock runs 10 minutes slow", async () => {
    const { engine, runId } = await sleepOnce(-SKEW_MS);

    expect(NAP_MS - (await timerDelayMs(runId))).toBeLessThan(1);
    await expectFiredOnTime(engine, runId);
  });
});
