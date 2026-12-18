import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { createTaskQueue } from "./task-queue.ts";

const QUEUE = "lanes/default";
const ACTIVE_NAMESPACES = 5;

interface Statement {
  readonly text: string;
  readonly values: unknown[];
}

interface PlanNode {
  readonly "Shared Hit Blocks": number;
  readonly "Shared Read Blocks": number;
}

function recordingPool(pool: Pool, statements: Statement[]): Pool {
  return new Proxy(pool, {
    get(target, property, receiver) {
      if (property !== "query") {
        return Reflect.get(target, property, receiver) as unknown;
      }
      return (text: string, values: unknown[]) => {
        statements.push({ text, values });
        return target.query(text, values);
      };
    },
  });
}

async function addIdleNamespaces(pool: Pool, from: number, to: number): Promise<void> {
  await pool.query(
    `with created as (
       insert into namespaces (name)
       select 'idle-' || i from generate_series($1::int, $2::int) as i
       returning id
     ),
     runs as (
       insert into workflow_runs (namespace_id, workflow_type)
       select id, 'idle' from created
       returning id, namespace_id
     )
     insert into tasks (namespace_id, run_id, queue_name, task_type, state, lease_seq)
     select namespace_id, id, $3, kind, 'COMPLETED', nextval('task_lease_seq')
     from runs cross join unnest(array['WORKFLOW_TASK', 'STEP_TASK']) as kind`,
    [from, to, QUEUE],
  );
  await pool.query("vacuum analyze tasks");
}

async function addActiveNamespaces(pool: Pool, count: number): Promise<void> {
  await pool.query(
    `with created as (
       insert into namespaces (name)
       select 'active-' || i from generate_series(1, $1::int) as i
       returning id
     ),
     runs as (
       insert into workflow_runs (namespace_id, workflow_type)
       select id, 'active' from created
       returning id, namespace_id
     )
     insert into tasks (namespace_id, run_id, queue_name, task_type, visible_at)
     select namespace_id, id, $2, 'STEP_TASK', now() + interval '1 hour' from runs`,
    [count, QUEUE],
  );
}

describe("the cost of an empty poll", () => {
  let database: IsolatedSchema;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    await addActiveNamespaces(database.pool, ACTIVE_NAMESPACES);
  });

  afterAll(async () => {
    await database.close();
  });

  async function emptyPollBlocks(): Promise<number> {
    const statements: Statement[] = [];
    const queue = createTaskQueue(recordingPool(database.pool, statements));
    for (let warm = 0; warm < 3; warm += 1) {
      expect(await queue.dequeue({ queueName: QUEUE, visibilityTimeoutMs: 1_000 })).toEqual([]);
    }
    const dequeue = statements.find((statement) => statement.text.startsWith("with lanes"));
    const client = await database.pool.connect();
    try {
      const explain = (): Promise<{ rows: { "QUERY PLAN": [{ Plan: PlanNode }] }[] }> =>
        client.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
          `explain (analyze, buffers, format json) ${dequeue?.text ?? ""}`,
          dequeue?.values,
        );
      await explain();
      const plan = await explain();
      const root = plan.rows[0]?.["QUERY PLAN"][0].Plan;
      return (root?.["Shared Hit Blocks"] ?? 0) + (root?.["Shared Read Blocks"] ?? 0);
    } finally {
      client.release();
    }
  }

  it("reads no more buffers with 1,000 mostly idle namespaces than with 10", async () => {
    await addIdleNamespaces(database.pool, 1, 10 - ACTIVE_NAMESPACES);
    const withTen = await emptyPollBlocks();
    await addIdleNamespaces(database.pool, 10 - ACTIVE_NAMESPACES + 1, 1_000 - ACTIVE_NAMESPACES);
    const withThousand = await emptyPollBlocks();

    expect(withThousand).toBeLessThanOrEqual(withTen + 10);
  });
});
