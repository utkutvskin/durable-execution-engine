import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEngineRuns, startEngines } from "./engine-kit.ts";
import { createChaosWorld, settle, type ChaosWorld } from "./world.ts";

describe("the chaos engine group", () => {
  let world: ChaosWorld;

  beforeAll(async () => {
    world = await createChaosWorld();
  });

  afterAll(async () => {
    await world.database.close();
  });

  it("finishes a run whose task already failed more often than an engine allows by default", async () => {
    const queueName = "chaos/engine-group-failures";
    const workload = await startEngineRuns(world, queueName, 1);
    await world.database.pool.query("update tasks set attempts = 20 where id = any($1::uuid[])", [
      [...workload.taskIds],
    ]);
    let failures = 0;
    const engines = startEngines({
      pool: world.database.pool,
      queueName,
      count: 1,
      concurrency: 1,
      visibilityTimeoutMs: 30_000,
      hooks: {
        onDecision: () => {
          if (failures === 0) {
            failures += 1;
            throw new Error("the connection died");
          }
        },
      },
    });
    try {
      expect(await settle(world, workload, () => Promise.resolve())).toBe(true);
      expect(failures).toBe(1);
      const parked = await world.database.pool.query(
        "select quarantine_reason from tasks where state = 'QUARANTINED'",
      );
      expect(parked.rows).toEqual([]);
    } finally {
      await engines.stop();
    }
  });
});
