import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChaosWorld, whenStuckOver, type ChaosWorld } from "./world.ts";

describe("whenStuckOver", () => {
  let world: ChaosWorld;

  beforeAll(async () => {
    world = await createChaosWorld();
  });

  afterAll(async () => {
    await world.database.close();
  });

  async function startedRun(): Promise<string> {
    const run = await world.database.pool.query<{ id: string }>(
      "insert into workflow_runs (namespace_id, workflow_type) values ($1, 'pipeline') returning id",
      [world.namespaceId],
    );
    const runId = run.rows[0]?.id ?? "";
    await world.store.append(runId, 0, [
      { type: "run_started", workflowType: "pipeline", input: {} },
    ]);
    return runId;
  }

  async function scheduleStep(runId: string, step: number): Promise<void> {
    await world.store.append(runId, step, [
      { type: "step_scheduled", stepId: `s${String(step)}`, stepType: "double", input: step },
    ]);
  }

  it("does not act while another run of the workload makes progress", async () => {
    const waiting = await startedRun();
    const moving = await startedRun();
    let actions = 0;
    const nudge = whenStuckOver(
      world,
      () => Promise.resolve([waiting, moving]),
      3,
      () => {
        actions += 1;
        return Promise.resolve();
      },
    );

    for (let step = 1; step <= 10; step += 1) {
      await scheduleStep(moving, step);
      await nudge();
    }

    expect(actions).toBe(0);
  });

  it("acts on a run that waits its turn when it is watched on its own", async () => {
    const waiting = await startedRun();
    const moving = await startedRun();
    let actions = 0;
    const nudge = whenStuckOver(
      world,
      () => Promise.resolve([waiting]),
      3,
      () => {
        actions += 1;
        return Promise.resolve();
      },
    );

    for (let step = 1; step <= 10; step += 1) {
      await scheduleStep(moving, step);
      await nudge();
    }

    expect(actions).toBe(3);
  });

  it("acts once per patience while no run of the workload moves", async () => {
    const first = await startedRun();
    const second = await startedRun();
    let actions = 0;
    const nudge = whenStuckOver(
      world,
      () => Promise.resolve([first, second]),
      3,
      () => {
        actions += 1;
        return Promise.resolve();
      },
    );

    for (let call = 0; call < 7; call += 1) {
      await nudge();
    }

    expect(actions).toBe(2);
  });
});
