import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import type { ClockSource } from "../workflow/sources.ts";
import type { DequeueFeatures } from "./dequeue-statement.ts";
import { createTaskQueue, type TaskType } from "./task-queue.ts";

interface Statement {
  readonly text: string;
  readonly values: unknown[];
}

interface PlanNode {
  readonly "Node Type": string;
  readonly "Relation Name"?: string;
  readonly Plans?: PlanNode[];
}

const NONE: DequeueFeatures = {
  priorities: false,
  concurrencyKeys: false,
  stickiness: false,
  pauses: false,
};

const GATED_TABLES = ["concurrency_slots", "run_stickiness", "worker_heartbeats", "pauses"];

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

describe("a dequeue built from the features in use", () => {
  let database: IsolatedSchema;
  let now: Date;
  let clock: ClockSource;
  let queueIndex = 0;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    now = new Date("2026-12-20T09:00:00.000Z");
    clock = { now: () => now };
  });

  afterAll(async () => {
    await database.close();
  });

  function nextQueue(): string {
    queueIndex += 1;
    return `features/${String(queueIndex)}`;
  }

  async function createRun(): Promise<{ namespaceId: string; runId: string }> {
    const created = await database.pool.query<{ namespace_id: string; id: string }>(
      `with namespace as (
         insert into namespaces (name) values ('features-' || gen_random_uuid()) returning id
       )
       insert into workflow_runs (namespace_id, workflow_type)
       select id, 'features' from namespace
       returning namespace_id, id`,
    );
    const row = created.rows[0];
    return { namespaceId: row?.namespace_id ?? "", runId: row?.id ?? "" };
  }

  async function enqueue(queueName: string, taskType: TaskType = "STEP_TASK") {
    const run = await createRun();
    const taskId = await createTaskQueue(database.pool, { clock }).enqueue({
      ...run,
      queueName,
      taskType,
    });
    return { ...run, taskId };
  }

  async function planRelations(features: Partial<DequeueFeatures>): Promise<{
    relations: (string | undefined)[];
    statements: Statement[];
  }> {
    const queueName = nextQueue();
    await enqueue(queueName);
    const statements: Statement[] = [];
    const recording = createTaskQueue(recordingPool(database.pool, statements), {
      clock,
      features,
    });
    await recording.dequeue({ queueName, visibilityTimeoutMs: 1_000, stickyFor: "worker-a" });
    const dequeue = statements.find((statement) => statement.text.startsWith("with lanes"));
    const plan = await database.pool.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
      `explain (format json) ${dequeue?.text ?? ""}`,
      dequeue?.values,
    );
    const nodes = flatten(plan.rows[0]?.["QUERY PLAN"][0].Plan ?? { "Node Type": "none" });
    return { relations: nodes.map((node) => node["Relation Name"]), statements };
  }

  it("plans none of the gated joins and reads no pause with every feature off", async () => {
    const { relations, statements } = await planRelations(NONE);

    for (const table of GATED_TABLES) {
      expect(relations).not.toContain(table);
    }
    expect(statements).toHaveLength(1);
  });

  it("plans the joins of concurrency keys and stickiness and reads the pauses with every feature on", async () => {
    const { relations, statements } = await planRelations({});

    expect(relations).toContain("concurrency_slots");
    expect(relations).toContain("run_stickiness");
    expect(statements.map((statement) => statement.text.trim().slice(0, 6))).toEqual([
      "select",
      "with l",
    ]);
  });

  it("delivers the task of a paused namespace when pauses are off", async () => {
    const queueName = nextQueue();
    const { namespaceId, taskId } = await enqueue(queueName);
    await database.pool.query("insert into pauses (scope, namespace_id) values ('namespace', $1)", [
      namespaceId,
    ]);

    const served = await createTaskQueue(database.pool, { clock }).dequeue({
      queueName,
      visibilityTimeoutMs: 1_000,
    });
    const unserved = await createTaskQueue(database.pool, {
      clock,
      features: { pauses: false },
    }).dequeue({ queueName, visibilityTimeoutMs: 1_000 });

    expect(served).toEqual([]);
    expect(unserved.map((task) => task.id)).toEqual([taskId]);
  });

  it("passes over a task with a concurrency key when concurrency keys are off", async () => {
    const queueName = nextQueue();
    const keyed = await enqueue(queueName);
    const plain = await enqueue(queueName);
    await database.pool.query(
      "update tasks set concurrency_key = 'k', concurrency_limit = 5 where id = $1",
      [keyed.taskId],
    );
    const queue = createTaskQueue(database.pool, { clock, features: { concurrencyKeys: false } });

    const leased = await queue.dequeue({ queueName, visibilityTimeoutMs: 1_000, limit: 10 });

    expect(leased.map((task) => task.id)).toEqual([plain.taskId]);
    const left = await database.pool.query<{ state: string }>(
      "select state from tasks where id = $1",
      [keyed.taskId],
    );
    expect(left.rows[0]?.state).toBe("PENDING");
  });

  it("delivers a workflow task another worker holds a live sticky claim on when stickiness is off", async () => {
    const queueName = nextQueue();
    const { runId, taskId } = await enqueue(queueName, "WORKFLOW_TASK");
    await database.pool.query(
      "insert into run_stickiness (run_id, worker_id, expires_at) values ($1, 'worker-b', $2)",
      [runId, new Date(now.getTime() + 60_000)],
    );
    const options = { queueName, visibilityTimeoutMs: 1_000, stickyFor: "worker-a" };

    const sticky = await createTaskQueue(database.pool, { clock }).dequeue(options);
    const free = await createTaskQueue(database.pool, {
      clock,
      features: { stickiness: false },
    }).dequeue(options);

    expect(sticky).toEqual([]);
    expect(free.map((task) => task.id)).toEqual([taskId]);
  });

  async function olderAndUrgent(): Promise<{ queueName: string; older: string; urgent: string }> {
    const queueName = nextQueue();
    const older = await enqueue(queueName);
    now = new Date(now.getTime() + 1_000);
    const urgent = await enqueue(queueName);
    await database.pool.query("update tasks set priority = 10 where id = $1", [urgent.taskId]);
    now = new Date(now.getTime() + 1_000);
    return { queueName, older: older.taskId, urgent: urgent.taskId };
  }

  it("takes the oldest lane first instead of the highest priority when priorities are off", async () => {
    const withPriorities = await olderAndUrgent();
    const withoutPriorities = await olderAndUrgent();

    const [prioritized] = await createTaskQueue(database.pool, { clock }).dequeue({
      queueName: withPriorities.queueName,
      visibilityTimeoutMs: 1_000,
    });
    const [fair] = await createTaskQueue(database.pool, {
      clock,
      features: { priorities: false },
    }).dequeue({ queueName: withoutPriorities.queueName, visibilityTimeoutMs: 1_000 });

    expect(prioritized?.id).toBe(withPriorities.urgent);
    expect(fair?.id).toBe(withoutPriorities.older);
  });
});
