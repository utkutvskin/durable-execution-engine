import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..", "..");

const DIRECT_WORKFLOW_TASK_INSERT = /insert into tasks\b[^;`]*?'WORKFLOW_TASK'/i;
const DIRECT_PENDING_MOVE = /\bset\s+state\s*=\s*'PENDING'/i;

const FRESH_RUN_CREATORS = [
  "packages/core/src/children/child-runs.ts",
  "packages/core/src/continuation/continued-run.ts",
  "packages/core/src/schedules/schedule-manager.ts",
];

const FRESH_RUN_FUNCTIONS = ["insert_run", "start_workflow"];

const ENQUEUE_FUNCTIONS = new Set(["enqueue_workflow_task", "requeue_task"]);

function sourceFiles(): string[] {
  return readdirSync(path.join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) =>
      readdirSync(path.join(root, "packages", entry.name, "src"), {
        withFileTypes: true,
        recursive: true,
      }),
    )
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .filter((entry) => !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts"))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .sort();
}

function filesMatching(pattern: RegExp): string[] {
  return sourceFiles().filter((file) => pattern.test(readFileSync(path.join(root, file), "utf8")));
}

function liveSqlFunctions(): Map<string, string> {
  const directory = path.join(root, "packages", "core", "migrations");
  const live = new Map<string, string>();
  const files = readdirSync(directory)
    .filter((name) => name.endsWith(".up.sql"))
    .sort();
  for (const file of files) {
    const sql = readFileSync(path.join(directory, file), "utf8");
    for (const [, name] of sql.matchAll(/drop function (?:if exists )?(\w+)/gi)) {
      if (name !== undefined) {
        live.delete(name);
      }
    }
    for (const [, name, body] of sql.matchAll(
      /create (?:or replace )?function (\w+)\(([\s\S]*?)\$\$;/gi,
    )) {
      if (name !== undefined && body !== undefined) {
        live.set(name, body);
      }
    }
  }
  return live;
}

function sqlFunctionsMatching(pattern: RegExp): string[] {
  return [...liveSqlFunctions()]
    .filter(([name, body]) => !ENQUEUE_FUNCTIONS.has(name) && pattern.test(body))
    .map(([name]) => name)
    .sort();
}

describe("writers of pending workflow tasks", () => {
  it("recognizes a direct workflow task insert and a direct move to pending", () => {
    expect(
      DIRECT_WORKFLOW_TASK_INSERT.test(
        "`insert into tasks (namespace_id, run_id, queue_name, task_type)\n values ($1, $2, $3, 'WORKFLOW_TASK')`",
      ),
    ).toBe(true);
    expect(
      DIRECT_PENDING_MOVE.test("update tasks\n set state = 'PENDING', lease_token = null"),
    ).toBe(true);
    expect(
      DIRECT_WORKFLOW_TASK_INSERT.test(
        "insert into tasks (run_id, task_type) values ($1, 'STEP_TASK');\n select 'WORKFLOW_TASK'",
      ),
    ).toBe(false);
  });

  it("inserts a workflow task directly only where the run is created in the same transaction", () => {
    expect(filesMatching(DIRECT_WORKFLOW_TASK_INSERT)).toEqual(FRESH_RUN_CREATORS);
  });

  it("moves no task to pending outside requeue_task", () => {
    expect(filesMatching(DIRECT_PENDING_MOVE)).toEqual([]);
    expect(sqlFunctionsMatching(DIRECT_PENDING_MOVE)).toEqual([]);
  });

  it("leaves only the run creating sql functions inserting a workflow task directly", () => {
    expect(sqlFunctionsMatching(DIRECT_WORKFLOW_TASK_INSERT)).toEqual(FRESH_RUN_FUNCTIONS);
  });

  it("keeps both enqueue functions and drops the merge trigger function", () => {
    const live = liveSqlFunctions();
    expect([...ENQUEUE_FUNCTIONS].filter((name) => !live.has(name))).toEqual([]);
    expect(live.has("tasks_merge_pending_workflow_task")).toBe(false);
  });
});
