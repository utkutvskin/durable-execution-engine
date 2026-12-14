import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { heldLeases, waitForTakeover } from "./takeover.ts";
import { createChaosWorld, startFlowRuns, type ChaosWorld } from "./world.ts";

describe("waitForTakeover", () => {
  let world: ChaosWorld;

  beforeAll(async () => {
    world = await createChaosWorld();
  });

  afterAll(async () => {
    await world.database.close();
  });

  async function leaseTo(taskId: string, workerId: string): Promise<void> {
    await world.database.pool.query(
      `update tasks set state = 'LEASED', lease_token = gen_random_uuid(), leased_by = $2,
              leased_at = now(), visible_at = now() + interval '1 minute'
       where id = $1`,
      [taskId, workerId],
    );
  }

  it("reads only the tasks a worker holds leased", async () => {
    const workload = await startFlowRuns(world, "chaos/takeover-held", 3);
    const [first, second] = workload.taskIds;
    await leaseTo(first ?? "", "frozen-held");
    await leaseTo(second ?? "", "someone-else");
    expect(await heldLeases(world, "frozen-held")).toEqual([first]);
  });

  it("reports none-held for a worker that holds no lease", async () => {
    await startFlowRuns(world, "chaos/takeover-none", 1);
    const held = await heldLeases(world, "frozen-none");
    expect(await waitForTakeover(world, "frozen-none", held, 1_000)).toBe("none-held");
  });

  it("reports taken-over once another worker leases a task the worker held", async () => {
    const workload = await startFlowRuns(world, "chaos/takeover-taken", 2);
    const [first, second] = workload.taskIds;
    await leaseTo(first ?? "", "frozen-taken");
    await leaseTo(second ?? "", "frozen-taken");
    const held = await heldLeases(world, "frozen-taken");
    const outcome = waitForTakeover(world, "frozen-taken", held, 5_000);
    await leaseTo(second ?? "", "thief");
    expect(await outcome).toBe("taken-over");
  });

  it("does not count a task the worker held being acked as a takeover", async () => {
    const workload = await startFlowRuns(world, "chaos/takeover-acked", 1);
    const [taskId] = workload.taskIds;
    await leaseTo(taskId ?? "", "frozen-acked");
    const held = await heldLeases(world, "frozen-acked");
    const outcome = waitForTakeover(world, "frozen-acked", held, 300);
    await world.database.pool.query(
      "update tasks set state = 'PENDING', lease_token = null, leased_by = null where id = $1",
      [taskId],
    );
    expect(await outcome).toBe("deadline");
  });

  it("reports deadline when no other worker takes a held task in time", async () => {
    const workload = await startFlowRuns(world, "chaos/takeover-deadline", 1);
    const [taskId] = workload.taskIds;
    await leaseTo(taskId ?? "", "frozen-deadline");
    const held = await heldLeases(world, "frozen-deadline");
    expect(await waitForTakeover(world, "frozen-deadline", held, 200)).toBe("deadline");
  });
});
