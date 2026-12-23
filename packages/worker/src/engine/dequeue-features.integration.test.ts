import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { defineStep, defineWorkflow, type Pool } from "@dee/core";
import { createRunService, type RunService } from "../../../api/src/internal.ts";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { createShiftableClock, type ShiftableClock } from "../chaos/world.ts";
import { startEngine, type Engine, type EngineOptions } from "./runtime.ts";

const EVERY_FEATURE_OFF = {
  priorities: false,
  concurrencyKeys: false,
  stickiness: false,
  pauses: false,
} as const;

describe("an engine with gated dequeue features", () => {
  let database: IsolatedSchema;
  let pool: Pool;
  let service: RunService;
  let clock: ShiftableClock;
  let namespaceId: string;
  const engines: Engine[] = [];
  const errors: unknown[] = [];

  const double = defineStep<number, number>("double", { handler: (value) => value * 2 });
  const doubler = defineWorkflow<number, number>("doubler", async (ctx, value) =>
    ctx.step(double, await ctx.step(double, value)),
  );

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
      workflows: [doubler],
      steps: [double],
      manual: true,
      leaderElection: false,
      partitions: false,
      ...options,
      onError: (error) => {
        errors.push(error);
      },
    });
    engines.push(engine);
    return engine;
  }

  async function runToClose(engine: Engine, runId: string): Promise<unknown> {
    for (let poll = 0; poll < 10; poll += 1) {
      await engine.poll();
    }
    const result = await pool.query<{ status: string; result: unknown }>(
      "select status, result from workflow_runs where id = $1",
      [runId],
    );
    return result.rows[0];
  }

  it("completes a run with every gated feature off", async () => {
    const engine = boot({ dequeueFeatures: EVERY_FEATURE_OFF });
    const { runId } = (await service.startRun(namespaceId, { workflowType: "doubler", input: 5 }))
      .run;

    expect(await runToClose(engine, runId)).toEqual({ status: "COMPLETED", result: 20 });
    expect(errors).toEqual([]);
  });

  it("claims no run for sticky routing when stickiness is off", async () => {
    const engine = boot({ dequeueFeatures: { stickiness: false } });
    const { runId } = (await service.startRun(namespaceId, { workflowType: "doubler", input: 1 }))
      .run;
    await runToClose(engine, runId);

    const claims = await pool.query("select 1 from run_stickiness where run_id = $1", [runId]);

    expect(claims.rowCount).toBe(0);
  });

  it("refuses sticky routing that disagrees with the stickiness feature", () => {
    expect(() => boot({ stickyRouting: true, dequeueFeatures: { stickiness: false } })).toThrow(
      RangeError,
    );
  });

  it("runs the tasks of a paused namespace when pauses are off", async () => {
    await pool.query("insert into pauses (scope, namespace_id) values ('namespace', $1)", [
      namespaceId,
    ]);
    const engine = boot({ dequeueFeatures: { pauses: false } });
    const { runId } = (await service.startRun(namespaceId, { workflowType: "doubler", input: 2 }))
      .run;

    expect(await runToClose(engine, runId)).toEqual({ status: "COMPLETED", result: 8 });
  });
});
