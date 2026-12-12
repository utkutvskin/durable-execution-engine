import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { createTimerScheduler } from "./timer-scheduler.ts";

const QUEUE = "default/workflows";
const SKEW_MS = 10 * 60_000;

describe("timers on database time", () => {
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
    await database.pool.query("delete from timers");
    await database.pool.query("delete from tasks");
    await database.pool.query("delete from workflow_task_results");
    await database.pool.query("delete from run_events");
    await database.pool.query("delete from workflow_runs");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function hostClockOffsetBy(offsetMs: number): void {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + offsetMs));
  }

  async function createRun(): Promise<string> {
    const run = await database.pool.query<{ id: string }>(
      "insert into workflow_runs (namespace_id, workflow_type, status, queue_name) values ($1, 'sleeper', 'RUNNING', $2) returning id",
      [namespaceId, QUEUE],
    );
    return run.rows[0]?.id ?? "";
  }

  async function timerRow(runId: string): Promise<{ fire_at: Date; created_at: Date }> {
    const result = await database.pool.query<{ fire_at: Date; created_at: Date }>(
      "select fire_at, created_at from timers where run_id = $1",
      [runId],
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new Error(`run ${runId} has no timer`);
    }
    return row;
  }

  async function insertTimer(runId: string, dueInMs: number): Promise<void> {
    await database.pool.query(
      `insert into timers (run_id, timer_id, fire_at)
       values ($1, 'timer-1', now() + $2 * interval '1 millisecond')`,
      [runId, dueInMs],
    );
  }

  it("fires a timer the database finds due on a host whose clock runs 10 minutes slow", async () => {
    const runId = await createRun();
    await insertTimer(runId, -1000);
    hostClockOffsetBy(-SKEW_MS);

    const report = await createTimerScheduler(database.pool, { queueName: QUEUE }).tick();

    expect(report.fired.map((timer) => timer.runId)).toEqual([runId]);
  });

  it("does not fire a timer the database finds not due on a host whose clock runs 10 minutes fast", async () => {
    const runId = await createRun();
    await insertTimer(runId, 60_000);
    hostClockOffsetBy(SKEW_MS);

    const report = await createTimerScheduler(database.pool, { queueName: QUEUE }).tick();

    expect(report.fired).toEqual([]);
    expect((await timerRow(runId)).fire_at.getTime()).toBeGreaterThan(Date.now() - SKEW_MS);
  });
});
