import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PoolClient } from "pg";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { EXECUTION_TIMEOUT_TIMER_ID } from "../timeouts/run-timeouts.ts";
import { createTimerScheduler, type TickReport } from "./timer-scheduler.ts";

const QUEUE = "default/workflows";
const START = new Date("2026-03-01T10:00:00.000Z");
const CLOSED_AT = new Date("2026-02-01T10:00:00.000Z");
const ROUNDS = 20;

describe("timer scheduler lock order", () => {
  let database: IsolatedSchema;
  let namespaceId: string;
  const clock = { now: () => START };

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
    await database.pool.query("delete from timers");
    await database.pool.query("delete from tasks");
    await database.pool.query("delete from run_events");
    await database.pool.query("delete from workflow_runs");
  });

  async function closedRunWithDueTimer(): Promise<string> {
    const run = await database.pool.query<{ id: string }>(
      `insert into workflow_runs (namespace_id, workflow_type, status, queue_name, closed_at)
       values ($1, 'sleeper', 'COMPLETED', $2, $3) returning id`,
      [namespaceId, QUEUE, CLOSED_AT],
    );
    const runId = run.rows[0]?.id ?? "";
    await database.pool.query(
      "insert into timers (run_id, timer_id, fire_at) values ($1, 'wake', $2)",
      [runId, CLOSED_AT],
    );
    return runId;
  }

  async function blockedBy(pid: number): Promise<boolean> {
    const result = await database.pool.query(
      "select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
      [pid],
    );
    return result.rowCount !== null && result.rowCount > 0;
  }

  async function purgeWhileTicking(
    holder: PoolClient,
    runId: string,
  ): Promise<PromiseSettledResult<unknown>[]> {
    await holder.query("begin");
    const pid = await holder.query<{ pid: number }>("select pg_backend_pid() as pid");
    await holder.query("select 1 from workflow_runs where id = $1 for no key update", [runId]);
    const progress = { settled: false };
    const tick: Promise<TickReport> = createTimerScheduler(database.pool, {
      queueName: QUEUE,
      clock,
    })
      .tick()
      .finally(() => {
        progress.settled = true;
      });
    const holderPid = pid.rows[0]?.pid ?? 0;
    while (!progress.settled && !(await blockedBy(holderPid))) {
      await holder.query("select 1");
    }
    const purge = holder.query("select * from purge_closed_runs($1, $2, 10, $2)", [
      namespaceId,
      START,
    ]);
    const outcomes = await Promise.allSettled([purge, tick]);
    await holder.query(
      outcomes.every((outcome) => outcome.status === "fulfilled") ? "commit" : "rollback",
    );
    return outcomes;
  }

  it(`purges a closed run with a due timer while the scheduler fires it, ${String(ROUNDS)} times without a deadlock`, async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const runId = await closedRunWithDueTimer();
      const holder = await database.pool.connect();
      try {
        const outcomes = await purgeWhileTicking(holder, runId);
        expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
      } finally {
        holder.release();
      }
      const left = await database.pool.query("select 1 from timers where run_id = $1", [runId]);
      expect(left.rowCount).toBe(0);
    }
  }, 30_000);

  it("skips the timer of a run another transaction holds and fires it on the next tick", async () => {
    const runs = await database.pool.query<{ id: string }>(
      `insert into workflow_runs (namespace_id, workflow_type, queue_name)
       values ($1, 'sleeper', $2), ($1, 'sleeper', $2) returning id`,
      [namespaceId, QUEUE],
    );
    const [held = "", free = ""] = runs.rows.map((run) => run.id);
    await database.pool.query(
      "insert into timers (run_id, timer_id, fire_at) values ($1, 'wake', $3), ($2, 'wake', $3)",
      [held, free, CLOSED_AT],
    );
    const scheduler = createTimerScheduler(database.pool, { queueName: QUEUE, clock });
    const holder = await database.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from workflow_runs where id = $1 for update", [held]);
      const first = await scheduler.tick();
      expect(first.fired.map((timer) => timer.runId)).toEqual([free]);
      await holder.query("commit");
    } finally {
      holder.release();
    }
    const second = await scheduler.tick();
    expect(second.fired.map((timer) => timer.runId)).toEqual([held]);
  });

  it.fails(
    "does not hold a child run while it waits for the parent to time the child out",
    async () => {
      const parent = await database.pool.query<{ id: string }>(
        "insert into workflow_runs (namespace_id, workflow_type, queue_name) values ($1, 'parent', $2) returning id",
        [namespaceId, QUEUE],
      );
      const parentId = parent.rows[0]?.id ?? "";
      const child = await database.pool.query<{ id: string }>(
        `insert into workflow_runs (namespace_id, workflow_type, queue_name, parent_run_id)
       values ($1, 'child', $2, $3) returning id`,
        [namespaceId, QUEUE, parentId],
      );
      const childId = child.rows[0]?.id ?? "";
      await database.pool.query(
        "insert into timers (run_id, timer_id, fire_at) values ($1, $2, $3)",
        [childId, EXECUTION_TIMEOUT_TIMER_ID, CLOSED_AT],
      );
      const scheduler = createTimerScheduler(database.pool, { queueName: QUEUE, clock });
      const holder = await database.pool.connect();
      try {
        await holder.query("begin");
        const pid = await holder.query<{ pid: number }>("select pg_backend_pid() as pid");
        await holder.query("select 1 from workflow_runs where id = $1 for update", [parentId]);
        const progress = { settled: false };
        const tick = scheduler.tick().finally(() => {
          progress.settled = true;
        });
        const holderPid = pid.rows[0]?.pid ?? 0;
        let blocked = false;
        while (!progress.settled && !blocked) {
          blocked = await blockedBy(holderPid);
        }
        await holder.query("commit");
        const first = await tick;
        expect({ blocked, fired: first.fired.length }).toEqual({ blocked: false, fired: 0 });
      } finally {
        holder.release();
      }
      const second = await scheduler.tick();
      expect(second.fired.map((timer) => timer.runId)).toEqual([childId]);
      const status = await database.pool.query<{ status: string }>(
        "select status from workflow_runs where id = $1",
        [childId],
      );
      expect(status.rows[0]?.status).toBe("TIMED_OUT");
    },
  );
});
