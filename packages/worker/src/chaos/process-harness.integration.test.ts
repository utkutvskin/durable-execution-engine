import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startEngineRuns } from "./engine-kit.ts";
import { spawnChaosChild } from "./process-harness.ts";
import { createChaosWorld, type ChaosWorld } from "./world.ts";

describe("chaos process harness", () => {
  let world: ChaosWorld;

  beforeAll(async () => {
    world = await createChaosWorld();
  });

  afterAll(async () => {
    await world.database.close();
  });

  it("rejects a wait for a checkpoint that an idle engine child never reaches", async () => {
    const child = spawnChaosChild({
      schema: world.database.schema,
      queueName: "idle-queue",
      crashPoint: "before-record",
      runtime: "engine",
    });
    try {
      await child.waitForLine("ready");
      await expect(child.waitForLine("checkpoint before-record", 300)).rejects.toThrow(
        'did not print "checkpoint before-record" within 300 ms',
      );
    } finally {
      await child.kill("SIGKILL");
    }
  });

  it("resolves with the line when it appears before the deadline", async () => {
    const child = spawnChaosChild({
      schema: world.database.schema,
      queueName: "ready-queue",
      runtime: "engine",
    });
    try {
      await expect(child.waitForLine("ready", 20_000)).resolves.toMatch(/^ready /);
    } finally {
      await child.kill("SIGKILL");
    }
  });

  it("rejects when the child exits before printing the line, with or without a deadline", async () => {
    const child = spawnChaosChild({
      schema: world.database.schema,
      queueName: "exit-queue",
      runtime: "engine",
    });
    await child.waitForLine("ready");
    const waiting = child.waitForLine("never printed", 20_000);
    await child.kill("SIGKILL");
    await expect(waiting).rejects.toThrow("child exited before printing");
  });

  it("tells how a child exited and what it wrote to stderr", async () => {
    const broken = spawnChaosChild({
      schema: world.database.schema,
      queueName: "",
      runtime: "engine",
    });
    await expect(broken.waitForLine("ready", 20_000)).rejects.toThrow("child exited before");
    expect(broken.describeExit()).toMatch(/^code 1, signal null, stderr: /);
    await vi.waitFor(() => {
      expect(broken.describeExit()).toContain("DEE_CHAOS_QUEUE is required");
    });

    const killed = spawnChaosChild({
      schema: world.database.schema,
      queueName: "killed-queue",
      runtime: "engine",
    });
    await killed.waitForLine("ready");
    await killed.kill("SIGKILL");
    expect(killed.describeExit()).toMatch(/^code null, signal SIGKILL, stderr: /);
  });

  it("stops and resumes a child with a signal that does not wait for it to exit", async () => {
    const child = spawnChaosChild({
      schema: world.database.schema,
      queueName: "frozen-queue",
      runtime: "engine",
      visibilityTimeoutMs: 1_500,
      concurrency: 2,
    });
    await child.waitForLine("ready");
    child.send("SIGSTOP");
    child.send("SIGCONT");
    expect(child.exited).toBe(false);
    await expect(child.kill("SIGKILL")).resolves.toEqual({ code: null, signal: "SIGKILL" });
    expect(child.exited).toBe(true);
  });

  it("announces the worker id its engine stamps on the tasks it leases", async () => {
    const queueName = "announced-identity-queue";
    const child = spawnChaosChild({
      schema: world.database.schema,
      queueName,
      runtime: "engine",
      maxStepDelayMs: 2_000,
    });
    try {
      const ready = await child.waitForLine("ready", 20_000);
      await startEngineRuns(world, queueName, 4);
      const leasedBy = await vi.waitFor(
        async () => {
          const row = await world.database.pool.query<{ leased_by: string }>(
            "select leased_by from tasks where queue_name = $1 and leased_by is not null limit 1",
            [queueName],
          );
          const found = row.rows[0]?.leased_by;
          expect(found).toBeDefined();
          return found;
        },
        { timeout: 15_000, interval: 10 },
      );
      expect(ready).toBe(`ready ${String(leasedBy)}`);
    } finally {
      await child.kill("SIGKILL");
    }
  }, 30_000);
});
