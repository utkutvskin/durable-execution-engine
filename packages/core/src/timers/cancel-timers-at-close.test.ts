import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { migrateDown, migrateUp } from "../db/migrator.ts";
import { createPostgresEventStore } from "../event-store/event-store.ts";
import { jsonCodec } from "../event-store/codec.ts";
import { createRunControl, terminateRunOnClient } from "../cancellation/run-control.ts";
import { createTimerScheduler } from "./timer-scheduler.ts";

const QUEUE = "default/workflows";
const FIRE_AT = new Date("2030-01-01T00:00:00.000Z");

describe("closing a run cancels its pending timers", () => {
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
    await database.pool.query("delete from run_events");
    await database.pool.query("delete from workflow_runs");
  });

  async function sleepingRun(): Promise<string> {
    const run = await database.pool.query<{ id: string }>(
      "insert into workflow_runs (namespace_id, workflow_type, queue_name) values ($1, 'sleeper', $2) returning id",
      [namespaceId, QUEUE],
    );
    const runId = run.rows[0]?.id ?? "";
    await createPostgresEventStore(database.pool).append(runId, 0, [
      { type: "run_started", workflowType: "sleeper", input: {} },
      { type: "timer_started", timerId: "nap", fireAt: FIRE_AT.toISOString() },
    ]);
    await database.pool.query(
      "insert into timers (run_id, timer_id, fire_at) values ($1, 'nap', $2), ($1, 'done', $2)",
      [runId, FIRE_AT],
    );
    return runId;
  }

  async function timerStates(runId: string): Promise<Record<string, string>> {
    const rows = await database.pool.query<{ timer_id: string; state: string }>(
      "select timer_id, state from timers where run_id = $1 order by timer_id",
      [runId],
    );
    return Object.fromEntries(rows.rows.map((row) => [row.timer_id, row.state]));
  }

  it("cancels every pending timer of a terminated run", async () => {
    const runId = await sleepingRun();

    await createRunControl(database.pool).terminateRun(runId, "operator");

    expect(await timerStates(runId)).toEqual({ done: "CANCELLED", nap: "CANCELLED" });
    const fired = await database.pool.query(
      "select fired_at from timers where run_id = $1 and fired_at is null",
      [runId],
    );
    expect(fired.rowCount).toBe(0);
  });

  it("cancels the timers in the transaction that closes the run and not after it", async () => {
    const runId = await sleepingRun();
    const client = await database.pool.connect();
    try {
      await client.query("begin");
      await terminateRunOnClient(client, jsonCodec, runId);
      const inside = await client.query<{ state: string }>(
        "select distinct state from timers where run_id = $1",
        [runId],
      );
      expect(inside.rows.map((row) => row.state)).toEqual(["CANCELLED"]);
      expect(await timerStates(runId)).toEqual({ done: "PENDING", nap: "PENDING" });
      await client.query("rollback");
    } finally {
      client.release();
    }
    expect(await timerStates(runId)).toEqual({ done: "PENDING", nap: "PENDING" });
  });

  it("leaves a fired timer fired when the run closes", async () => {
    const runId = await sleepingRun();
    await database.pool.query(
      "update timers set state = 'FIRED', fired_at = $2 where run_id = $1 and timer_id = 'done'",
      [runId, FIRE_AT],
    );

    await createRunControl(database.pool).terminateRun(runId);

    expect(await timerStates(runId)).toEqual({ done: "FIRED", nap: "CANCELLED" });
  });

  it("keeps the timers of a run whose row changes but stays running", async () => {
    const runId = await sleepingRun();

    await database.pool.query(
      "update workflow_runs set status = 'RUNNING', updated_at = now() where id = $1",
      [runId],
    );

    expect(await timerStates(runId)).toEqual({ done: "PENDING", nap: "PENDING" });
  });

  it("leaves no due timer of a terminated run for the scheduler", async () => {
    const runId = await sleepingRun();
    await createRunControl(database.pool).terminateRun(runId);

    const report = await createTimerScheduler(database.pool, {
      queueName: QUEUE,
      clock: { now: () => new Date(FIRE_AT.getTime() + 1000) },
    }).tick();

    expect(report).toEqual({ fired: [], cancelled: 0 });
    expect(await timerStates(runId)).toEqual({ done: "CANCELLED", nap: "CANCELLED" });
  });
});

describe("migration 0040_cancel_timers_at_close", () => {
  let database: IsolatedSchema;

  async function revertThrough(id: string): Promise<string[]> {
    const reverted: string[] = [];
    while (reverted.at(-1) !== id) {
      const [last] = await migrateDown(database.pool);
      if (last === undefined) {
        throw new Error(`migration ${id} is not applied`);
      }
      reverted.push(last);
    }
    return reverted;
  }

  beforeAll(async () => {
    database = await createIsolatedDatabase();
  });

  afterAll(async () => {
    await database.close();
  });

  it("cancels the pending timers that runs closed before it kept", async () => {
    const reverted = await revertThrough("0040_cancel_timers_at_close");
    const namespace = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    const runs = await database.pool.query<{ id: string; status: string }>(
      `insert into workflow_runs (namespace_id, workflow_type, status, queue_name)
       values ($1, 'sleeper', 'COMPLETED', $2), ($1, 'sleeper', 'RUNNING', $2)
       returning id, status`,
      [namespace.rows[0]?.id, QUEUE],
    );
    await database.pool.query(
      "insert into timers (run_id, timer_id, fire_at) select id, 'nap', $2 from unnest($1::uuid[]) as run (id)",
      [runs.rows.map((run) => run.id), FIRE_AT],
    );

    expect(await migrateUp(database.pool)).toEqual([...reverted].reverse());

    const states = await database.pool.query<{ status: string; state: string }>(
      "select r.status, t.state from timers t join workflow_runs r on r.id = t.run_id order by r.status",
    );
    expect(states.rows).toEqual([
      { status: "COMPLETED", state: "CANCELLED" },
      { status: "RUNNING", state: "PENDING" },
    ]);
  });
});
