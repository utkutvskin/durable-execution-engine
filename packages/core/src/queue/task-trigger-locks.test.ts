import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PoolClient } from "pg";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";

const QUEUE = "trigger-locks";

const RUN_LOCKING_STATEMENT =
  /\bworkflow_runs\b[^;]*\bfor\s+(no\s+key\s+update|update|key\s+share|share)\b|\b(update|delete\s+from)\s+workflow_runs\b|\block\s+(table\s+)?workflow_runs\b/i;

interface TaskTrigger {
  readonly trigger: string;
  readonly source: string;
}

describe("triggers on tasks take no lock on workflow_runs", () => {
  let database: IsolatedSchema;
  let namespaceId: string;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await database.pool.query("truncate namespaces cascade");
    const namespace = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    namespaceId = namespace.rows[0]?.id ?? "";
  });

  async function taskTriggers(): Promise<TaskTrigger[]> {
    const result = await database.pool.query<TaskTrigger>(
      `select trigger.tgname as trigger, function.prosrc as source
       from pg_trigger trigger
       join pg_proc function on function.oid = trigger.tgfoid
       where trigger.tgrelid = 'tasks'::regclass and not trigger.tgisinternal
       order by trigger.tgname`,
    );
    return result.rows;
  }

  async function runLockingTriggers(): Promise<string[]> {
    return (await taskTriggers())
      .filter((trigger) => RUN_LOCKING_STATEMENT.test(trigger.source))
      .map((trigger) => trigger.trigger);
  }

  async function newRun(): Promise<string> {
    const run = await database.pool.query<{ id: string }>(
      "insert into workflow_runs (namespace_id, workflow_type, queue_name) values ($1, 'w', $2) returning id",
      [namespaceId, QUEUE],
    );
    return run.rows[0]?.id ?? "";
  }

  async function whileRunHeld<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const holder: PoolClient = await database.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from workflow_runs where id = $1 for no key update", [runId]);
      return await work();
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  }

  async function withinLockTimeout(sql: string, values: readonly unknown[]): Promise<number> {
    const client = await database.pool.connect();
    try {
      await client.query("begin");
      await client.query("set local lock_timeout = '1s'");
      const result = await client.query(sql, [...values]);
      await client.query("commit");
      return result.rowCount ?? 0;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  it("still has triggers on tasks to inspect", async () => {
    expect((await taskTriggers()).length).toBeGreaterThan(0);
  });

  it.fails("has no trigger on tasks whose function locks or writes workflow_runs", async () => {
    expect(await runLockingTriggers()).toEqual([]);
  });

  it("flags a planted trigger on tasks that locks the run of the row", async () => {
    await database.pool.query(
      `create function planted_run_lock() returns trigger language plpgsql as $$
       begin
         perform 1 from workflow_runs run where run.id = new.run_id for no key update;
         return new;
       end;
       $$`,
    );
    await database.pool.query(
      `create trigger planted_run_lock before insert on tasks
       for each row execute function planted_run_lock()`,
    );
    try {
      expect(await runLockingTriggers()).toContain("planted_run_lock");
    } finally {
      await database.pool.query("drop trigger planted_run_lock on tasks");
      await database.pool.query("drop function planted_run_lock()");
    }
  });

  it.fails("inserts a pending workflow task while another transaction holds its run", async () => {
    const runId = await newRun();

    const inserted = await whileRunHeld(runId, () =>
      withinLockTimeout(
        `insert into tasks (namespace_id, run_id, queue_name, task_type)
         values ($1, $2, $3, 'WORKFLOW_TASK')`,
        [namespaceId, runId, QUEUE],
      ),
    );

    expect(inserted).toBe(1);
  });

  it.fails(
    "moves a leased workflow task back to pending while another transaction holds its run",
    async () => {
      const runId = await newRun();
      const task = await database.pool.query<{ id: string }>(
        `insert into tasks (namespace_id, run_id, queue_name, task_type, state, lease_token)
       values ($1, $2, $3, 'WORKFLOW_TASK', 'LEASED', gen_random_uuid()) returning id`,
        [namespaceId, runId, QUEUE],
      );

      const moved = await whileRunHeld(runId, () =>
        withinLockTimeout("update tasks set state = 'PENDING', lease_token = null where id = $1", [
          task.rows[0]?.id,
        ]),
      );

      expect(moved).toBe(1);
    },
  );
});
