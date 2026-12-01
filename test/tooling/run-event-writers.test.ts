import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..", "..");

const APPENDING_CALL =
  /appendEventsOnClient\(|\.append\(\s*\w+,|insert into run_events|append_run_events\(|record_workflow_task\(|record_step_result\(|insert_run\(|start_workflow\(/i;

const DEFINES_THE_STATEMENT = new Set(["packages/core/src/event-store/event-store.ts"]);

function sourceFiles(directory: string): string[] {
  return readdirSync(path.join(root, directory), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .filter((entry) => !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts"))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
}

function appendingSourceFiles(): string[] {
  const packages = readdirSync(path.join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `packages/${entry.name}/src`);
  return packages
    .flatMap((directory) => sourceFiles(directory))
    .filter((file) => !DEFINES_THE_STATEMENT.has(file))
    .filter((file) => APPENDING_CALL.test(readFileSync(path.join(root, file), "utf8")))
    .sort();
}

function appendingSqlFunctions(): string[] {
  const directory = path.join(root, "packages", "core", "migrations");
  const names = new Set<string>();
  for (const file of readdirSync(directory).filter((name) => name.endsWith(".up.sql"))) {
    const sql = readFileSync(path.join(directory, file), "utf8");
    for (const match of sql.matchAll(/create (?:or replace )?function (\w+)\(([\s\S]*?)\$\$;/gi)) {
      const [, name, body] = match;
      if (name !== undefined && body?.toLowerCase().includes("insert into run_events")) {
        names.add(name);
      }
    }
  }
  return [...names].sort();
}

function writerAdr(): string {
  const decisions = readFileSync(path.join(root, "docs", "DECISIONS.md"), "utf8");
  const start = decisions.indexOf("## ADR-0071:");
  const end = decisions.indexOf("\n## ", start + 1);
  return decisions.slice(start, end === -1 ? undefined : end);
}

function fileNames(adr: string): Set<string> {
  const named = new Set<string>();
  let directory = "";
  for (const [reference] of adr.matchAll(/`[\w./-]+\.ts`/g)) {
    const file = reference.slice(1, -1);
    if (file.includes("/")) {
      directory = path.dirname(file);
      named.add(file);
    } else {
      named.add(`${directory}/${file}`);
    }
  }
  return named;
}

describe("writers of run_events", () => {
  it("finds the writers it is meant to find", () => {
    const writers = appendingSourceFiles();
    expect(writers).toContain("packages/core/src/retry/attempt-log.ts");
    expect(writers).toContain("packages/core/src/signals/signal-service.ts");
    expect(writers).toContain("packages/core/src/idempotency/recorder.ts");
    expect(appendingSqlFunctions()).toEqual([
      "append_run_events",
      "insert_run",
      "record_step_result",
      "record_workflow_task",
      "start_workflow",
    ]);
  });

  it("names every source file that appends to run_events in adr-0071", () => {
    const named = fileNames(writerAdr());
    const unnamed = appendingSourceFiles().filter((file) => !named.has(file));
    expect(unnamed).toEqual([]);
  });

  it("names every sql function that inserts into run_events in adr-0071", () => {
    const adr = writerAdr();
    const unnamed = appendingSqlFunctions().filter((name) => !adr.includes(`\`${name}\``));
    expect(unnamed).toEqual([]);
  });

  it("names no source file in adr-0071 that does not exist", () => {
    const missing = [...fileNames(writerAdr())].filter((file) => {
      try {
        readFileSync(path.join(root, file));
        return false;
      } catch {
        return true;
      }
    });
    expect(missing).toEqual([]);
  });
});
