import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import type { ClockSource } from "../workflow/sources.ts";
import { createTaskQueue, type TaskQueue } from "./task-queue.ts";

interface Statement {
  readonly text: string;
  readonly values: unknown[];
}

interface PlanNode {
  readonly "Node Type": string;
  readonly "Relation Name"?: string;
  readonly "Function Name"?: string;
  readonly Plans?: PlanNode[];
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

function flatten(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(flatten)];
}

describe("a dequeue over the lanes with open tasks", () => {
  let database: IsolatedSchema;
  let now: Date;
  let clock: ClockSource;
  let queue: TaskQueue;
  let queueIndex = 0;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    now = new Date("2026-12-18T09:00:00.000Z");
    clock = { now: () => now };
    queue = createTaskQueue(database.pool, { clock });
  });

  afterAll(async () => {
    await database.close();
  });

  function nextQueue(): string {
    queueIndex += 1;
    return `open-lanes/${String(queueIndex)}`;
  }

  async function createRun(): Promise<{ namespaceId: string; runId: string }> {
    const created = await database.pool.query<{ namespace_id: string; id: string }>(
      `with namespace as (
         insert into namespaces (name) values ('open-lanes-' || gen_random_uuid()) returning id
       )
       insert into workflow_runs (namespace_id, workflow_type)
       select id, 'open-lanes' from namespace
       returning namespace_id, id`,
    );
    const row = created.rows[0];
    return { namespaceId: row?.namespace_id ?? "", runId: row?.id ?? "" };
  }

  it("serves a namespace created after the queue was polled empty", async () => {
    const queueName = nextQueue();
    expect(await queue.dequeue({ queueName, visibilityTimeoutMs: 1_000 })).toEqual([]);
    const { namespaceId, runId } = await createRun();
    const taskId = await queue.enqueue({ namespaceId, runId, queueName, taskType: "STEP_TASK" });

    const leased = await queue.dequeue({ queueName, visibilityTimeoutMs: 1_000 });

    expect(leased.map((task) => task.id)).toEqual([taskId]);
  });

  it("redelivers an expired lease from a lane that has no pending task", async () => {
    const queueName = nextQueue();
    const { namespaceId, runId } = await createRun();
    const taskId = await queue.enqueue({ namespaceId, runId, queueName, taskType: "STEP_TASK" });
    const [first] = await queue.dequeue({ queueName, visibilityTimeoutMs: 1_000 });
    expect(first?.id).toBe(taskId);
    expect(await queue.dequeue({ queueName, visibilityTimeoutMs: 1_000 })).toEqual([]);

    now = new Date(now.getTime() + 1_001);
    const [again] = await queue.dequeue({ queueName, visibilityTimeoutMs: 1_000 });

    expect(again?.id).toBe(taskId);
    expect(again?.leaseToken).not.toBe(first?.leaseToken);
  });

  it("still serves every namespace with a waiting task when most namespaces are idle", async () => {
    const queueName = nextQueue();
    await database.pool.query(
      "insert into namespaces (name) select 'open-lanes-idle-' || i from generate_series(1, 200) as i",
    );
    const busy = await Promise.all([createRun(), createRun(), createRun()]);
    const taskIds = await Promise.all(
      busy.map(({ namespaceId, runId }) =>
        queue.enqueue({ namespaceId, runId, queueName, taskType: "WORKFLOW_TASK" }),
      ),
    );

    const leased = await queue.dequeue({ queueName, visibilityTimeoutMs: 1_000, limit: 10 });

    expect(leased.map((task) => task.id).sort()).toEqual([...taskIds].sort());
  });

  it("plans the dequeue without reading the namespaces table", async () => {
    const queueName = nextQueue();
    const { namespaceId, runId } = await createRun();
    await queue.enqueue({ namespaceId, runId, queueName, taskType: "STEP_TASK" });
    const statements: Statement[] = [];
    const recording = createTaskQueue(recordingPool(database.pool, statements), { clock });
    await recording.dequeue({ queueName, visibilityTimeoutMs: 1_000 });
    const dequeue = statements.find((statement) => statement.text.startsWith("with lanes"));

    const plan = await database.pool.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
      `explain (format json) ${dequeue?.text ?? ""}`,
      dequeue?.values,
    );
    const nodes = flatten(plan.rows[0]?.["QUERY PLAN"][0].Plan ?? { "Node Type": "none" });

    expect(nodes.map((node) => node["Relation Name"])).not.toContain("namespaces");
    expect(nodes.map((node) => node["Function Name"])).toContain("open_dequeue_lanes");
    expect(nodes.map((node) => node["Function Name"])).not.toContain("dequeue_lane_namespaces");
  });
});
