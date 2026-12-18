import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { formatEmptyPollMarkdown, measureEmptyPolls, type EmptyPollRow } from "./empty-poll.ts";

describe("the empty poll benchmark", () => {
  let database: IsolatedSchema;
  let rows: EmptyPollRow[];

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    rows = await measureEmptyPolls({
      pool: database.pool,
      queueName: "empty-poll",
      namespaceCounts: [1_000, 10, 100],
      polls: 10,
      warmup: 3,
    });
  });

  afterAll(async () => {
    await database.close();
  });

  it("measures each namespace count once, in ascending order", () => {
    expect(rows.map((row) => row.namespaces)).toEqual([10, 100, 1_000]);
    expect(rows.every((row) => row.polls === 10)).toBe(true);
  });

  it("leaves the tasks of the active namespaces in the queue", async () => {
    const open = await database.pool.query<{ state: string; count: string }>(
      "select state, count(*) from tasks where state <> 'COMPLETED' group by state",
    );
    expect(open.rows).toEqual([{ state: "PENDING", count: "5" }]);
  });

  it("touches as many buffers with 1,000 namespaces as with 10", () => {
    const [ten, , thousand] = rows;
    expect(ten?.buffers).toBeGreaterThan(0);
    expect(thousand?.buffers ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      (ten?.buffers ?? 0) + 10,
    );
  });

  it("adds an idle namespace with a completed task of each type", async () => {
    const idle = await database.pool.query<{ task_type: string; count: string }>(
      `select task_type, count(*) from tasks where state = 'COMPLETED'
       group by task_type order by task_type`,
    );
    expect(idle.rows).toEqual([
      { task_type: "STEP_TASK", count: "995" },
      { task_type: "WORKFLOW_TASK", count: "995" },
    ]);
  });

  it("renders a markdown row per namespace count", () => {
    const markdown = formatEmptyPollMarkdown(rows).trimEnd().split("\n");
    expect(markdown).toHaveLength(2 + rows.length);
    expect(markdown[0]).toBe("| Namespaces | Polls | p50 (ms) | p95 (ms) | Buffers per dequeue |");
    expect(markdown[4]).toMatch(/^\| 1000 \| 10 \| \d+\.\d{2} \| \d+\.\d{2} \| \d+ \|$/);
  });
});
