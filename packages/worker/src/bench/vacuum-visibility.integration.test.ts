import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PoolClient } from "@dee/core";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { vacuumUntilAllVisible } from "./empty-poll.ts";

describe("vacuuming tasks until every page is all-visible", () => {
  let database: IsolatedSchema;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
  });

  afterAll(async () => {
    await database.close();
  });

  async function addTasks(count: number): Promise<void> {
    await database.pool.query(
      `with created as (
         insert into namespaces (name) select 'visibility-' || gen_random_uuid()
         from generate_series(1, $1::int)
         returning id
       ),
       runs as (
         insert into workflow_runs (namespace_id, workflow_type)
         select id, 'visibility' from created
         returning id, namespace_id
       )
       insert into tasks (namespace_id, run_id, queue_name, task_type, state)
       select namespace_id, id, 'visibility', 'STEP_TASK', 'COMPLETED' from runs`,
      [count],
    );
  }

  async function holdSnapshot(): Promise<PoolClient> {
    const holder = await database.pool.connect();
    await holder.query("begin isolation level repeatable read");
    await holder.query("select 1");
    return holder;
  }

  it("gets there when no other session holds an older snapshot for long", async () => {
    await addTasks(200);

    await expect(vacuumUntilAllVisible(database.pool)).resolves.toBe(true);
  });

  it("does not get there while another session holds a snapshot older than the rows", async () => {
    const holder = await holdSnapshot();
    try {
      await addTasks(200);

      await expect(vacuumUntilAllVisible(database.pool, { attempts: 2, pauseMs: 1 })).resolves.toBe(
        false,
      );
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  });

  it("gets there once the older snapshot is released", async () => {
    const holder = await holdSnapshot();
    await addTasks(200);
    await holder.query("rollback");
    holder.release();

    await expect(vacuumUntilAllVisible(database.pool)).resolves.toBe(true);
  });
});
