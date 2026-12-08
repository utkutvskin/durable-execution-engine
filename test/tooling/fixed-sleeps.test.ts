import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ALLOW_LIST_HEADING,
  checkFixedSleeps,
  findFixedSleeps,
  isTestFile,
  parseAllowList,
  scanFixedSleeps,
} from "../../scripts/fixed-sleeps-lib.mjs";

const root = path.resolve(import.meta.dirname, "..", "..");

const plantedSleep = `
it("does not start the run", async () => {
  await new Promise<void>((resolve) => setTimeout(resolve, 300));
  expect(started).toBe(false);
});
`;

describe("the fixed sleep guard", () => {
  const temporary: string[] = [];

  afterEach(() => {
    for (const directory of temporary.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("finds no fixed sleep in the repository beyond the list in docs/DEFERRED.md", () => {
    expect(scanFixedSleeps(root).problems).toEqual([]);
  });

  it("fails on a sleep planted before a negative assertion in a test file", () => {
    const planted = mkdtempSync(path.join(tmpdir(), "dee-fixed-sleeps-"));
    temporary.push(planted);
    cpSync(path.join(root, "docs"), path.join(planted, "docs"), { recursive: true });
    mkdirSync(path.join(planted, "packages", "worker", "src"), { recursive: true });
    writeFileSync(path.join(planted, "packages", "worker", "src", "planted.test.ts"), plantedSleep);
    for (const directory of ["apps", "examples", "test"]) {
      mkdirSync(path.join(planted, directory));
    }

    const { problems } = scanFixedSleeps(planted);

    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain(
      "packages/worker/src/planted.test.ts has 1 fixed sleeps outside a polling loop, 0 allowed",
    );
    expect(problems[0]).toContain("packages/worker/src/planted.test.ts:3 setTimeout(resolve, 300)");
    expect(problems[1]).toContain("packages/api/src/hardening.test.ts is allowed 1");
  });

  it("finds a sleep imported from node:timers/promises under any name", () => {
    const source = `
import { setTimeout as delay } from "node:timers/promises";
it("stays idle", async () => {
  await delay(100);
  expect(calls).toEqual([]);
});
`;
    expect(findFixedSleeps(source, "a.test.ts")).toEqual([{ line: 4, text: "delay(100)" }]);
  });

  it("counts a sleep in a loop that only counts rounds as fixed", () => {
    const source = `
for (let round = 0; round < 50; round += 1) {
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
}
expect(status).toBe("RUNNING");
`;
    expect(findFixedSleeps(source, "a.test.ts")).toHaveLength(1);
  });

  it("leaves a sleep that paces a poll ending on a condition", () => {
    const source = `
for (let attempt = 0; attempt < 3000; attempt += 1) {
  if (await condition()) {
    return;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
}
for (let attempt = 0; attempt < 50 && reply?.status !== 200; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 20));
}
while (snapshots === 0 && Date.now() < deadline) {
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
}
`;
    expect(findFixedSleeps(source, "a.test.ts")).toEqual([]);
  });

  it("leaves fake timers and timers that resolve no promise", () => {
    const source = `
const timers = {
  setTimeout(callback: () => void, delayMs: number): unknown {
    return setTimeout(callback, delayMs);
  },
};
const handle = setTimeout(() => undefined, 1);
await new Promise((resolve) => setImmediate(resolve));
await ctx.sleep(60_000);
`;
    expect(findFixedSleeps(source, "a.test.ts")).toEqual([]);
  });

  it("reads the allowed counts from docs/DEFERRED.md and reports a stale allowance", () => {
    const markdown = [
      "# Deferred",
      ALLOW_LIST_HEADING,
      "",
      "- `a.test.ts` (2): a reason.",
      "- `b.test.ts` (1): another reason.",
      "",
      "## Something else",
      "- `c.test.ts` (5): not part of the list.",
    ].join("\n");
    const allowed = parseAllowList(markdown);
    const sleep = { line: 1, text: "setTimeout(resolve, 1)" };

    expect([...allowed.entries()]).toEqual([
      ["a.test.ts", 2],
      ["b.test.ts", 1],
    ]);
    expect(checkFixedSleeps(new Map([["a.test.ts", [sleep, sleep]]]), allowed)).toEqual([
      "b.test.ts is allowed 1 fixed sleeps in docs/DEFERRED.md but has 0; lower the count",
    ]);
    expect(() => parseAllowList("# Deferred\n")).toThrow(ALLOW_LIST_HEADING);
  });

  it("reads test files and test helpers only", () => {
    expect(isTestFile("packages/worker/src/engine/engine.integration.test.ts")).toBe(true);
    expect(isTestFile("packages/worker/src/test-support.ts")).toBe(true);
    expect(isTestFile("packages/core/src/db/test-harness.ts")).toBe(true);
    expect(isTestFile("packages/worker/src/worker.ts")).toBe(false);
    expect(isTestFile("test/fixtures/history-gate/record.ts")).toBe(false);
  });
});
