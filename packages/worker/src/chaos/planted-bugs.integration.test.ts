import { createTaskQueue, type LeasedTask, type TaskQueue } from "@dee/core/internal";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parsePlantedBug, plantBug } from "./planted-bugs.ts";
import { createChaosWorld, createShiftableClock, startFlowRuns, type ChaosWorld } from "./world.ts";

describe("planted bugs", () => {
  let world: ChaosWorld;

  beforeAll(async () => {
    world = await createChaosWorld();
  });

  afterAll(async () => {
    await world.database.close();
  });

  async function redelivered(queueName: string): Promise<{
    readonly queue: TaskQueue;
    readonly first: LeasedTask;
    readonly second: LeasedTask;
  }> {
    const clock = createShiftableClock();
    const queue = createTaskQueue(world.database.pool, { clock });
    await startFlowRuns(world, queueName, 1, clock);
    const [first] = await queue.dequeue({ queueName, visibilityTimeoutMs: 1_000 });
    clock.shift(5_000);
    const [second] = await queue.dequeue({ queueName, visibilityTimeoutMs: 30_000 });
    if (first === undefined || second === undefined) {
      throw new Error("the task was not delivered twice");
    }
    return { queue, first, second };
  }

  it("refuses an ack with a lease token that is no longer current on the real queue", async () => {
    const { queue, first, second } = await redelivered("plant-control");
    await expect(queue.ack(first.id, first.leaseToken)).resolves.toBe(false);
    await expect(queue.ack(second.id, second.leaseToken)).resolves.toBe(true);
  });

  it("lets the ack of a delivery that lost its lease complete the task another delivery holds", async () => {
    const { first, second } = await redelivered("plant-stale-ack");
    let planted = 0;
    const queue = createTaskQueue(
      plantBug(world.database.pool, "ack-skips-lease-check", () => {
        planted += 1;
      }),
    );
    await expect(queue.ack(first.id, first.leaseToken)).resolves.toBe(true);
    await expect(queue.ack(second.id, second.leaseToken)).resolves.toBe(false);
    expect(planted).toBe(2);
  });

  it("still refuses to ack a task that is no longer leased", async () => {
    const { queue: real, second } = await redelivered("plant-acked");
    await real.ack(second.id, second.leaseToken);
    const queue = createTaskQueue(plantBug(world.database.pool, "ack-skips-lease-check"));
    await expect(queue.ack(second.id, second.leaseToken)).resolves.toBe(false);
  });

  it("leaves the nack and the lease extension of a stale delivery refused", async () => {
    const { first } = await redelivered("plant-nack");
    let planted = 0;
    const queue = createTaskQueue(
      plantBug(world.database.pool, "ack-skips-lease-check", () => {
        planted += 1;
      }),
    );
    await expect(queue.nack(first.id, first.leaseToken)).resolves.toBe(false);
    await expect(queue.extend(first.id, first.leaseToken, 30_000)).resolves.toBe(false);
    expect(planted).toBe(0);
  });

  it("plants the bug in an ack sent on a client checked out of the pool too", async () => {
    const { first } = await redelivered("plant-client");
    const pool = plantBug(world.database.pool, "ack-skips-lease-check");
    const client = await pool.connect();
    try {
      const acked = await client.query({
        text: `update tasks set state = 'COMPLETED', lease_token = null
               from unnest($1::uuid[], $2::uuid[]) as settled (id, lease_token)
               where tasks.id = settled.id and tasks.lease_token = settled.lease_token
                 and tasks.state = 'LEASED'
               returning tasks.id`,
        values: [[first.id], [first.leaseToken]],
      });
      expect(acked.rowCount).toBe(1);
    } finally {
      client.release();
    }
  });

  it("knows the name of every bug it can plant and nothing else", () => {
    expect(parsePlantedBug("ack-skips-lease-check")).toBe("ack-skips-lease-check");
    expect(parsePlantedBug("skip-everything")).toBeUndefined();
    expect(parsePlantedBug(undefined)).toBeUndefined();
  });
});
