import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createIsolatedDatabase,
  createIsolatedSchema,
  type IsolatedSchema,
} from "../db/test-harness.ts";
import { createTaskQueue } from "../queue/task-queue.ts";
import { createJanitor } from "./janitor.ts";
import { createRecoveryMetrics } from "./metrics.ts";

const START = new Date("2026-03-01T12:00:00.000Z");

function movableClock(): { now(): Date; advance(ms: number): void } {
  let elapsed = 0;
  return {
    now: () => new Date(START.getTime() + elapsed),
    advance(ms: number): void {
      elapsed += ms;
    },
  };
}

describe("janitor", () => {
  let database: IsolatedSchema;
  let namespaceId: string;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    const namespace = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    namespaceId = namespace.rows[0]?.id ?? "";
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await database.pool.query("delete from tasks");
    await database.pool.query("delete from timers");
    await database.pool.query("delete from run_events");
    await database.pool.query("delete from workflow_runs");
  });

  async function createRun(createdAt: Date, status = "RUNNING", queueName = "q"): Promise<string> {
    const result = await database.pool.query<{ id: string }>(
      `insert into workflow_runs (namespace_id, workflow_type, status, created_at, queue_name)
       values ($1, 'ship-order', $2, $3, $4) returning id`,
      [namespaceId, status, createdAt, queueName],
    );
    return result.rows[0]?.id ?? "";
  }

  async function taskRow(
    taskId: string,
  ): Promise<{ state: string; leased_by: string | null; reclaim_count: number }> {
    const result = await database.pool.query<{
      state: string;
      leased_by: string | null;
      reclaim_count: number;
    }>("select state, leased_by, reclaim_count from tasks where id = $1", [taskId]);
    const row = result.rows[0];
    if (row === undefined) {
      throw new Error("task row missing");
    }
    return row;
  }

  it("stamps the worker identity on a leased task and clears it on ack", async () => {
    const clock = movableClock();
    const queue = createTaskQueue(database.pool, { clock });
    const runId = await createRun(START);
    const taskId = await queue.enqueue({
      namespaceId,
      runId,
      queueName: "q",
      taskType: "STEP_TASK",
    });

    const [leased] = await queue.dequeue({
      queueName: "q",
      visibilityTimeoutMs: 1000,
      workerId: "worker-a",
      workerVersion: "1.4.0",
    });
    const stamped = await database.pool.query<{ leased_by: string; leased_by_version: string }>(
      "select leased_by, leased_by_version from tasks where id = $1",
      [taskId],
    );
    expect(stamped.rows[0]).toEqual({ leased_by: "worker-a", leased_by_version: "1.4.0" });

    await queue.ack(taskId, leased?.leaseToken ?? "");
    expect((await taskRow(taskId)).leased_by).toBeNull();
  });

  it("reclaims a lease whose visibility timeout passed and reports who held it", async () => {
    const clock = movableClock();
    const queue = createTaskQueue(database.pool, { clock });
    const janitor = createJanitor(database.pool, { clock });
    const runId = await createRun(START);
    const taskId = await queue.enqueue({
      namespaceId,
      runId,
      queueName: "q",
      taskType: "STEP_TASK",
    });
    await queue.dequeue({
      queueName: "q",
      visibilityTimeoutMs: 10_000,
      workerId: "worker-a",
      workerVersion: "1.4.0",
    });

    clock.advance(10_001);
    const reclaimed = await janitor.reclaimOrphanedLeases();

    expect(reclaimed).toEqual([
      {
        taskId,
        runId,
        queueName: "q",
        attempts: 1,
        leasedBy: "worker-a",
        leasedByVersion: "1.4.0",
        quarantined: false,
      },
    ]);
    expect(await taskRow(taskId)).toEqual({ state: "PENDING", leased_by: null, reclaim_count: 1 });
  });

  it("leaves a lease that is still within its visibility timeout alone", async () => {
    const clock = movableClock();
    const queue = createTaskQueue(database.pool, { clock });
    const janitor = createJanitor(database.pool, { clock });
    const runId = await createRun(START);
    const taskId = await queue.enqueue({
      namespaceId,
      runId,
      queueName: "q",
      taskType: "STEP_TASK",
    });
    await queue.dequeue({ queueName: "q", visibilityTimeoutMs: 10_000 });

    clock.advance(9000);

    expect(await janitor.reclaimOrphanedLeases()).toEqual([]);
    expect((await taskRow(taskId)).state).toBe("LEASED");
  });

  it("makes a reclaimed task deliverable again with a new lease token and a bumped attempt count", async () => {
    const clock = movableClock();
    const queue = createTaskQueue(database.pool, { clock });
    const janitor = createJanitor(database.pool, { clock });
    const runId = await createRun(START);
    await queue.enqueue({ namespaceId, runId, queueName: "q", taskType: "STEP_TASK" });
    const [first] = await queue.dequeue({ queueName: "q", visibilityTimeoutMs: 1000 });

    clock.advance(1000);
    await janitor.reclaimOrphanedLeases();
    const [second] = await queue.dequeue({ queueName: "q", visibilityTimeoutMs: 1000 });

    expect(second?.id).toBe(first?.id);
    expect(second?.attempts).toBe(2);
    expect(second?.leaseToken).not.toBe(first?.leaseToken);
    expect(await queue.ack(first?.id ?? "", first?.leaseToken ?? "")).toBe(false);
  });

  it("counts reclaims per worker in the recovery metrics", async () => {
    const clock = movableClock();
    const queue = createTaskQueue(database.pool, { clock });
    const metrics = createRecoveryMetrics();
    const janitor = createJanitor(database.pool, { clock, metrics });
    const runId = await createRun(START);
    for (let index = 0; index < 3; index += 1) {
      await queue.enqueue({ namespaceId, runId, queueName: "q", taskType: "STEP_TASK" });
    }
    await queue.dequeue({ queueName: "q", visibilityTimeoutMs: 1000, limit: 2, workerId: "a" });
    await queue.dequeue({ queueName: "q", visibilityTimeoutMs: 1000, workerId: "b" });

    clock.advance(1000);
    await janitor.sweep();

    const snapshot = metrics.snapshot();
    expect(snapshot.leasesReclaimed).toBe(3);
    expect(snapshot.reclaimedByWorker).toEqual({ a: 2, b: 1 });
    expect(snapshot.sweeps).toBe(1);
    expect(snapshot.lastSweepAt).toEqual(clock.now());
  });

  it("detects a running run with no open task and no pending timer once the grace period passed", async () => {
    const clock = movableClock();
    const janitor = createJanitor(database.pool, { clock });
    const runId = await createRun(START);

    expect(await janitor.findStalledRuns({ graceMs: 60_000, queueName: "q" })).toEqual([]);

    clock.advance(60_000);
    expect(await janitor.findStalledRuns({ graceMs: 60_000, queueName: "q" })).toEqual([
      { runId, namespaceId, workflowType: "ship-order" },
    ]);
  });

  it("does not call a run stalled while it has an open task, a pending timer or is terminal", async () => {
    const clock = movableClock();
    const queue = createTaskQueue(database.pool, { clock });
    const janitor = createJanitor(database.pool, { clock });
    const withTask = await createRun(START);
    await queue.enqueue({
      namespaceId,
      runId: withTask,
      queueName: "q",
      taskType: "WORKFLOW_TASK",
    });
    const withTimer = await createRun(START);
    await database.pool.query(
      "insert into timers (run_id, timer_id, fire_at) values ($1, 'timer-1', $2)",
      [withTimer, new Date(START.getTime() + 3_600_000)],
    );
    await createRun(START, "COMPLETED");

    clock.advance(120_000);

    expect(await janitor.findStalledRuns({ graceMs: 60_000, queueName: "q" })).toEqual([]);
  });

  it("treats a run whose only task was acked as stalled", async () => {
    const clock = movableClock();
    const queue = createTaskQueue(database.pool, { clock });
    const janitor = createJanitor(database.pool, { clock });
    const runId = await createRun(START);
    const taskId = await queue.enqueue({
      namespaceId,
      runId,
      queueName: "q",
      taskType: "STEP_TASK",
    });
    const [leased] = await queue.dequeue({ queueName: "q", visibilityTimeoutMs: 1000 });
    await queue.ack(taskId, leased?.leaseToken ?? "");

    clock.advance(60_000);

    const stalled = await janitor.findStalledRuns({ graceMs: 30_000, queueName: "q" });
    expect(stalled.map((run) => run.runId)).toEqual([runId]);
  });

  it("recovers a stalled run by enqueuing exactly one workflow task, even when two janitors race", async () => {
    const clock = movableClock();
    const first = createJanitor(database.pool, { clock });
    const second = createJanitor(database.pool, { clock });
    const runId = await createRun(START, "RUNNING", "default/workflows");
    clock.advance(60_000);
    const options = { graceMs: 30_000, queueName: "default/workflows" };

    const results = await Promise.all([
      first.recoverStalledRuns(options),
      second.recoverStalledRuns(options),
    ]);

    expect(results.flat().map((run) => run.runId)).toEqual([runId]);
    const tasks = await database.pool.query<{ task_type: string; queue_name: string }>(
      "select task_type, queue_name from tasks where run_id = $1",
      [runId],
    );
    expect(tasks.rows).toEqual([{ task_type: "WORKFLOW_TASK", queue_name: "default/workflows" }]);
    expect(await first.findStalledRuns({ graceMs: 30_000, queueName: "q" })).toEqual([]);
  });

  it("sweeps leases and stalled runs together and records both in the metrics", async () => {
    const clock = movableClock();
    const queue = createTaskQueue(database.pool, { clock });
    const metrics = createRecoveryMetrics();
    const janitor = createJanitor(database.pool, { clock, metrics });
    const leasedRun = await createRun(START);
    await queue.enqueue({
      namespaceId,
      runId: leasedRun,
      queueName: "q",
      taskType: "STEP_TASK",
    });
    await queue.dequeue({ queueName: "q", visibilityTimeoutMs: 1000 });
    const lostRun = await createRun(START);
    clock.advance(60_000);

    const report = await janitor.sweep({ graceMs: 30_000, queueName: "q" });

    expect(report.reclaimed).toHaveLength(1);
    expect(report.recovered.map((run) => run.runId)).toEqual([lostRun]);
    expect(metrics.snapshot()).toMatchObject({
      leasesReclaimed: 1,
      stalledRunsDetected: 1,
      stalledRunsRecovered: 1,
      sweeps: 1,
    });
  });

  it("recovers stalled runs while another schema of the database holds its own recovery lock", async () => {
    const other = await createIsolatedSchema();
    const holder = await other.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(7201201)");
      const clock = movableClock();
      const janitor = createJanitor(database.pool, { clock });
      const lostRun = await createRun(START);
      clock.advance(60_000);
      const recovered = await janitor.recoverStalledRuns({ graceMs: 30_000, queueName: "q" });
      expect(recovered.map((run) => run.runId)).toEqual([lostRun]);
    } finally {
      await holder.query("rollback");
      holder.release();
      await other.close();
    }
  });

  it("recovers nothing while another recovery of the same schema holds the lock", async () => {
    const holder = await database.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtext(current_schema()), 7201201)");
      const clock = movableClock();
      const janitor = createJanitor(database.pool, { clock });
      await createRun(START);
      clock.advance(60_000);
      expect(await janitor.recoverStalledRuns({ graceMs: 30_000, queueName: "q" })).toEqual([]);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  });

  async function blockedBy(pid: number): Promise<boolean> {
    const result = await database.pool.query(
      "select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
      [pid],
    );
    return result.rowCount !== null && result.rowCount > 0;
  }

  it("reclaims without deadlocking a transaction that locked the run before acking its step task", async () => {
    const clock = movableClock();
    const queue = createTaskQueue(database.pool, { clock });
    const janitor = createJanitor(database.pool, { clock });
    const runId = await createRun(START);
    await queue.enqueue({ namespaceId, runId, queueName: "q", taskType: "WORKFLOW_TASK" });
    const stepTaskId = await queue.enqueue({
      namespaceId,
      runId,
      queueName: "q",
      taskType: "STEP_TASK",
    });
    await queue.dequeue({ queueName: "q", visibilityTimeoutMs: 1000, limit: 2 });
    clock.advance(1000);

    const holder = await database.pool.connect();
    try {
      await holder.query("begin");
      const pid = await holder.query<{ pid: number }>("select pg_backend_pid() as pid");
      await holder.query("select 1 from workflow_runs where id = $1 for update", [runId]);
      const progress = { settled: false };
      const reclaim = janitor.reclaimOrphanedLeases().finally(() => {
        progress.settled = true;
      });
      const holderPid = pid.rows[0]?.pid ?? 0;
      while (!progress.settled && !(await blockedBy(holderPid))) {
        await holder.query("select 1");
      }
      const acked = holder.query(
        "update tasks set state = 'COMPLETED', lease_token = null where id = $1",
        [stepTaskId],
      );
      const outcomes = await Promise.allSettled([acked, reclaim]);
      await holder.query("commit");

      expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
    } finally {
      holder.release();
    }
    expect((await taskRow(stepTaskId)).state).toBe("COMPLETED");
    const later = await janitor.reclaimOrphanedLeases();
    expect(later.map((task) => task.runId)).toEqual([runId]);
  });

  it.fails(
    "recovers the stalled runs it can lock and skips a run another transaction holds",
    async () => {
      const clock = movableClock();
      const janitor = createJanitor(database.pool, { clock });
      const held = await createRun(START);
      const free = await createRun(START);
      clock.advance(60_000);
      const holder = await database.pool.connect();
      try {
        await holder.query("begin");
        const pid = await holder.query<{ pid: number }>("select pg_backend_pid() as pid");
        await holder.query("select 1 from workflow_runs where id = $1 for update", [held]);
        const progress = { settled: false };
        const recovery = janitor
          .recoverStalledRuns({ graceMs: 30_000, queueName: "q" })
          .finally(() => {
            progress.settled = true;
          });
        const holderPid = pid.rows[0]?.pid ?? 0;
        let blocked = false;
        while (!progress.settled && !blocked) {
          blocked = await blockedBy(holderPid);
        }
        await holder.query("commit");
        const recovered = await recovery;
        expect({ blocked, recovered: recovered.map((run) => run.runId) }).toEqual({
          blocked: false,
          recovered: [free],
        });
      } finally {
        holder.release();
      }
    },
  );

  it("rejects a negative grace period", async () => {
    const janitor = createJanitor(database.pool);
    await expect(janitor.findStalledRuns({ graceMs: -1, queueName: "q" })).rejects.toThrow(
      RangeError,
    );
  });

  describe("poison pill protection", () => {
    async function crashOnce(
      queue: ReturnType<typeof createTaskQueue>,
      janitor: ReturnType<typeof createJanitor>,
      clock: ReturnType<typeof movableClock>,
      queueName = "q",
    ): Promise<void> {
      await queue.dequeue({ queueName, visibilityTimeoutMs: 10_000 });
      clock.advance(10_001);
      await janitor.reclaimOrphanedLeases();
    }

    it("quarantines a task whose lease was lost three times and stops delivering it", async () => {
      const clock = movableClock();
      const queue = createTaskQueue(database.pool, { clock });
      const metrics = createRecoveryMetrics();
      const janitor = createJanitor(database.pool, { clock, metrics });
      const runId = await createRun(START);
      const taskId = await queue.enqueue({
        namespaceId,
        runId,
        queueName: "q",
        taskType: "STEP_TASK",
      });

      await crashOnce(queue, janitor, clock);
      await crashOnce(queue, janitor, clock);
      expect((await taskRow(taskId)).state).toBe("PENDING");
      await crashOnce(queue, janitor, clock);

      expect((await taskRow(taskId)).state).toBe("QUARANTINED");
      expect(await queue.dequeue({ queueName: "q", visibilityTimeoutMs: 10_000 })).toEqual([]);
      expect(metrics.snapshot().tasksQuarantined).toBe(1);
    });

    it("keeps the queue moving: healthy tasks are delivered while the poison pill sits in quarantine", async () => {
      const clock = movableClock();
      const queue = createTaskQueue(database.pool, { clock });
      const janitor = createJanitor(database.pool, { clock });
      const runId = await createRun(START);
      const poison = await queue.enqueue({
        namespaceId,
        runId,
        queueName: "q",
        taskType: "STEP_TASK",
      });
      for (let crash = 0; crash < 3; crash += 1) {
        await crashOnce(queue, janitor, clock);
      }
      const healthy = await queue.enqueue({
        namespaceId,
        runId,
        queueName: "q",
        taskType: "STEP_TASK",
      });

      const delivered = await queue.dequeue({ queueName: "q", visibilityTimeoutMs: 10_000 });

      expect(delivered.map((task) => task.id)).toEqual([healthy]);
      expect((await taskRow(poison)).state).toBe("QUARANTINED");
    });

    it("reports the quarantined flag only on the reclaim that crossed the threshold", async () => {
      const clock = movableClock();
      const queue = createTaskQueue(database.pool, { clock });
      const janitor = createJanitor(database.pool, { clock, poisonThreshold: 2 });
      const runId = await createRun(START);
      await queue.enqueue({ namespaceId, runId, queueName: "q", taskType: "STEP_TASK" });

      await queue.dequeue({ queueName: "q", visibilityTimeoutMs: 10_000 });
      clock.advance(10_001);
      const first = await janitor.reclaimOrphanedLeases();
      await queue.dequeue({ queueName: "q", visibilityTimeoutMs: 10_000 });
      clock.advance(10_001);
      const second = await janitor.reclaimOrphanedLeases();

      expect(first.map((task) => task.quarantined)).toEqual([false]);
      expect(second.map((task) => task.quarantined)).toEqual([true]);
    });

    it("lists quarantined tasks by namespace and releases one with a fresh budget", async () => {
      const clock = movableClock();
      const queue = createTaskQueue(database.pool, { clock });
      const janitor = createJanitor(database.pool, { clock });
      const other = await database.pool.query<{ id: string }>(
        "insert into namespaces (name) values ('other') returning id",
      );
      const runId = await createRun(START);
      const taskId = await queue.enqueue({
        namespaceId,
        runId,
        queueName: "q",
        taskType: "STEP_TASK",
      });
      for (let crash = 0; crash < 3; crash += 1) {
        await crashOnce(queue, janitor, clock);
      }

      const listed = await janitor.listQuarantined(namespaceId);
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({
        taskId,
        runId,
        reclaimCount: 3,
        reason: "lease lost 3 times",
      });
      expect(await janitor.listQuarantined(other.rows[0]?.id)).toEqual([]);

      expect(await janitor.releaseQuarantined(taskId)).toBe(true);
      expect(await janitor.releaseQuarantined(taskId)).toBe(false);
      expect(await taskRow(taskId)).toMatchObject({ state: "PENDING", reclaim_count: 0 });
      const delivered = await queue.dequeue({ queueName: "q", visibilityTimeoutMs: 10_000 });
      expect(delivered.map((task) => task.id)).toEqual([taskId]);
    });

    it("releases only within the given namespace", async () => {
      const clock = movableClock();
      const queue = createTaskQueue(database.pool, { clock });
      const janitor = createJanitor(database.pool, { clock });
      const other = await database.pool.query<{ id: string }>(
        "insert into namespaces (name) values ('release-elsewhere') returning id",
      );
      const runId = await createRun(START);
      const taskId = await queue.enqueue({
        namespaceId,
        runId,
        queueName: "q",
        taskType: "STEP_TASK",
      });
      for (let crash = 0; crash < 3; crash += 1) {
        await crashOnce(queue, janitor, clock);
      }
      expect(await janitor.releaseQuarantined(taskId, other.rows[0]?.id)).toBe(false);
      expect(await janitor.releaseQuarantined("not-a-uuid")).toBe(false);
      expect(await taskRow(taskId)).toMatchObject({ state: "QUARANTINED" });
      expect(await janitor.releaseQuarantined(taskId, namespaceId)).toBe(true);
      expect(await taskRow(taskId)).toMatchObject({ state: "PENDING", reclaim_count: 0 });
    });

    it("merges a released workflow task into the pending one its run already has", async () => {
      const clock = movableClock();
      const queue = createTaskQueue(database.pool, { clock });
      const janitor = createJanitor(database.pool, { clock });
      const runId = await createRun(START);
      const quarantined = await queue.enqueue({
        namespaceId,
        runId,
        queueName: "q",
        taskType: "WORKFLOW_TASK",
      });
      for (let crash = 0; crash < 3; crash += 1) {
        await crashOnce(queue, janitor, clock);
      }
      expect(await taskRow(quarantined)).toMatchObject({ state: "QUARANTINED" });
      const pending = await queue.enqueue({
        namespaceId,
        runId,
        queueName: "q",
        taskType: "WORKFLOW_TASK",
      });
      expect(pending).not.toBe(quarantined);

      expect(await janitor.releaseQuarantined(quarantined)).toBe(true);
      expect(await taskRow(quarantined)).toMatchObject({ state: "COMPLETED" });
      expect(await taskRow(pending)).toMatchObject({ state: "PENDING" });
      const delivered = await queue.dequeue({ queueName: "q", visibilityTimeoutMs: 10_000 });
      expect(delivered.map((task) => task.id)).toEqual([pending]);
    });

    it("does not treat a run with a quarantined task as stalled", async () => {
      const clock = movableClock();
      const queue = createTaskQueue(database.pool, { clock });
      const janitor = createJanitor(database.pool, { clock });
      const runId = await createRun(START);
      await queue.enqueue({ namespaceId, runId, queueName: "q", taskType: "STEP_TASK" });
      for (let crash = 0; crash < 3; crash += 1) {
        await crashOnce(queue, janitor, clock);
      }
      clock.advance(3_600_000);

      expect(await janitor.findStalledRuns({ graceMs: 60_000, queueName: "q" })).toEqual([]);
    });

    it("rejects a threshold that is not a positive integer", () => {
      expect(() => createJanitor(database.pool, { poisonThreshold: 0 })).toThrow(RangeError);
    });
  });
});
