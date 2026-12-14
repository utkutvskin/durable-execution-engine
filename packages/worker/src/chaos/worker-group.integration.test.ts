import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createChaosWorld, startFlowRuns, startWorkers, type ChaosWorld } from "./world.ts";

describe("the recorder worker group", () => {
  let world: ChaosWorld;

  beforeAll(async () => {
    world = await createChaosWorld();
  });

  afterAll(async () => {
    await world.database.close();
  });

  async function orphanLease(taskId: string, reclaims: number): Promise<void> {
    await world.database.pool.query(
      `update tasks
       set state = 'LEASED', lease_token = gen_random_uuid(), leased_at = now() - interval '2 minutes',
           visible_at = now() - interval '1 minute', reclaim_count = $2, attempts = $2 + 1
       where id = $1`,
      [taskId, reclaims],
    );
  }

  async function statusOf(runId: string): Promise<string | undefined> {
    const row = await world.database.pool.query<{ status: string }>(
      "select status from workflow_runs where id = $1",
      [runId],
    );
    return row.rows[0]?.status;
  }

  it.fails("finishes a step task whose lease a fault orphaned for the third time", async () => {
    const workload = await startFlowRuns(world, "chaos/worker-group-third-orphan", 1);
    const [runId] = workload.runIds;
    const [taskId] = workload.taskIds;
    await orphanLease(taskId ?? "", 2);
    const workers = startWorkers({
      pool: world.database.pool,
      store: world.store,
      queueName: "chaos/worker-group-third-orphan",
      count: 1,
      concurrency: 1,
      visibilityTimeoutMs: 30_000,
      heartbeatIntervalMs: 5_000,
    });
    try {
      await vi.waitFor(
        async () => {
          expect(await statusOf(runId ?? "")).toBe("COMPLETED");
        },
        { timeout: 5_000, interval: 20 },
      );
    } finally {
      await workers.stop();
    }
  });
});
