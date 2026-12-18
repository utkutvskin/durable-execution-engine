import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { createTaskQueue, type TaskQueue, type TaskType } from "./task-queue.ts";

const QUEUE = "lanes/default";
const OTHER_QUEUE = "lanes/other";
const BOTH_TYPES: TaskType[] = ["WORKFLOW_TASK", "STEP_TASK"];

interface Lane {
  readonly namespace_id: string;
  readonly task_type: string;
}

describe("open_dequeue_lanes", () => {
  let database: IsolatedSchema;
  let queue: TaskQueue;
  let namespaces: string[];
  let runs: string[];

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    queue = createTaskQueue(database.pool);
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await database.pool.query("delete from tasks");
    await database.pool.query("delete from workflow_runs");
    await database.pool.query("delete from namespaces");
    const created = await database.pool.query<{ id: string }>(
      `insert into namespaces (name) select 'lanes-' || i from generate_series(1, 3) as i
       returning id`,
    );
    namespaces = created.rows.map((row) => row.id).sort();
    const started = await database.pool.query<{ id: string; namespace_id: string }>(
      `insert into workflow_runs (namespace_id, workflow_type)
       select id, 'lanes' from unnest($1::uuid[]) as id
       returning id, namespace_id`,
      [namespaces],
    );
    runs = namespaces.map(
      (namespace) => started.rows.find((row) => row.namespace_id === namespace)?.id ?? "",
    );
  });

  function namespaceAt(index: number): string {
    return namespaces[index] ?? "";
  }

  async function enqueue(index: number, taskType: TaskType, queueName = QUEUE): Promise<string> {
    return queue.enqueue({
      namespaceId: namespaceAt(index),
      runId: runs[index] ?? "",
      queueName,
      taskType,
    });
  }

  async function lanes(taskTypes: TaskType[] = BOTH_TYPES, queueName = QUEUE): Promise<Lane[]> {
    const result = await database.pool.query<Lane>(
      "select namespace_id, task_type from open_dequeue_lanes($1, $2)",
      [queueName, taskTypes],
    );
    return result.rows;
  }

  it("returns each namespace and task type with an open task once, in index order", async () => {
    await enqueue(2, "STEP_TASK");
    await enqueue(0, "STEP_TASK");
    await enqueue(0, "STEP_TASK");
    await enqueue(0, "WORKFLOW_TASK");

    expect(await lanes()).toEqual([
      { namespace_id: namespaceAt(0), task_type: "STEP_TASK" },
      { namespace_id: namespaceAt(0), task_type: "WORKFLOW_TASK" },
      { namespace_id: namespaceAt(2), task_type: "STEP_TASK" },
    ]);
  });

  it("counts a leased task as open and leaves out completed and quarantined ones", async () => {
    await enqueue(0, "STEP_TASK");
    await enqueue(1, "STEP_TASK");
    await enqueue(2, "STEP_TASK");
    await database.pool.query(
      `update tasks set state = case namespace_id when $1 then 'LEASED' when $2 then 'COMPLETED'
                                    else 'QUARANTINED' end`,
      [namespaceAt(0), namespaceAt(1)],
    );

    expect(await lanes()).toEqual([{ namespace_id: namespaceAt(0), task_type: "STEP_TASK" }]);
  });

  it("leaves out the tasks of other queues", async () => {
    await enqueue(0, "STEP_TASK", OTHER_QUEUE);
    await enqueue(1, "STEP_TASK");

    expect(await lanes()).toEqual([{ namespace_id: namespaceAt(1), task_type: "STEP_TASK" }]);
    expect(await lanes(BOTH_TYPES, OTHER_QUEUE)).toEqual([
      { namespace_id: namespaceAt(0), task_type: "STEP_TASK" },
    ]);
  });

  it("returns only the task types asked for", async () => {
    await enqueue(0, "STEP_TASK");
    await enqueue(1, "WORKFLOW_TASK");

    expect(await lanes(["WORKFLOW_TASK"])).toEqual([
      { namespace_id: namespaceAt(1), task_type: "WORKFLOW_TASK" },
    ]);
  });

  it("drops a lane when its last task is acked and lists it again on the next enqueue", async () => {
    await enqueue(1, "STEP_TASK");
    const [leased] = await queue.dequeue({ queueName: QUEUE, visibilityTimeoutMs: 1_000 });
    expect(await lanes()).toHaveLength(1);

    expect(await queue.ack(leased?.id ?? "", leased?.leaseToken ?? "")).toBe(true);
    expect(await lanes()).toEqual([]);

    await enqueue(1, "STEP_TASK");
    expect(await lanes()).toEqual([{ namespace_id: namespaceAt(1), task_type: "STEP_TASK" }]);
  });

  it("returns nothing for a queue without open tasks", async () => {
    expect(await lanes()).toEqual([]);
  });
});
