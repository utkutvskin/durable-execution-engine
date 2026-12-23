import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTaskQueue } from "@dee/core/internal";
import { createChaosWorld, describeStuckRuns, verifyWorkload, type ChaosWorld } from "./world.ts";

describe("describeStuckRuns", () => {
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

  async function enqueue(runId: string, taskType: "STEP_TASK" | "WORKFLOW_TASK"): Promise<void> {
    await createTaskQueue(world.database.pool).enqueue({
      namespaceId: world.namespaceId,
      runId,
      queueName: "stuck",
      taskType,
      payload: {},
    });
  }

  it("names the newest event of a stuck run and says when it has no open task", async () => {
    const runId = await startedRun();

    const described = await describeStuckRuns(world, [runId]);

    expect(described).toEqual([
      `run ${runId} waiting on null, last event 1 run_started: no open task`,
    ]);
  });

  it("lists the open tasks of a stuck run with their state, attempts and reclaims", async () => {
    const runId = await startedRun();
    await enqueue(runId, "WORKFLOW_TASK");
    await world.database.pool.query(
      "update tasks set reclaim_count = 2, visible_at = clock_timestamp() + interval '1 hour' where run_id = $1",
      [runId],
    );

    const [described] = await describeStuckRuns(world, [runId]);

    expect(described).toMatch(
      new RegExp(
        `^run ${runId} .*: WORKFLOW_TASK \\S+ PENDING attempts 0 reclaims 2 visible \\d+ ms from now$`,
      ),
    );
    expect(Number(/visible (\d+) ms/.exec(described ?? "")?.[1])).toBeGreaterThan(3_500_000);
  });

  it("names the holder of a leased task and leaves completed tasks out", async () => {
    const runId = await startedRun();
    await enqueue(runId, "STEP_TASK");
    const queue = createTaskQueue(world.database.pool);
    const [leased] = await queue.dequeue({
      queueName: "stuck",
      visibilityTimeoutMs: 30_000,
      limit: 1,
      workerId: "engine-7",
    });
    await enqueue(runId, "WORKFLOW_TASK");
    await world.database.pool.query(
      "update tasks set state = 'COMPLETED' where run_id = $1 and task_type = 'WORKFLOW_TASK'",
      [runId],
    );

    const [described] = await describeStuckRuns(world, [runId]);

    expect(leased?.runId).toBe(runId);
    expect(described).toContain("STEP_TASK");
    expect(described).toContain("LEASED");
    expect(described).toContain("leased by engine-7");
    expect(described).not.toContain("WORKFLOW_TASK");
  });

  it("leaves out runs that are no longer running", async () => {
    const open = await startedRun();
    const closed = await startedRun();
    await world.database.pool.query("update workflow_runs set status = 'COMPLETED' where id = $1", [
      closed,
    ]);

    const described = await describeStuckRuns(world, [open, closed]);

    expect(described).toHaveLength(1);
    expect(described[0]).toContain(open);
  });

  it("puts the stuck runs into the workload-converged violation", async () => {
    const runId = await startedRun();
    await enqueue(runId, "STEP_TASK");

    const report = await verifyWorkload(
      world,
      { runIds: [runId], expectedResults: new Map(), taskIds: [] },
      false,
    );

    const converged = report.violations.find((found) => found.check === "workload-converged");
    expect(converged?.detail).toMatch(
      new RegExp(
        `^not every run reached a terminal state before the deadline; run ${runId} .*STEP_TASK`,
      ),
    );
  });
});
