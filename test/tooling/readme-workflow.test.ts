import { readFileSync } from "node:fs";
import path from "node:path";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import * as core from "@dee/core";
import { toWorkflowModule, type WorkflowModule } from "../../packages/cli/src/modules.ts";
import { startTestEnvironment, type TestEnvironment } from "../../packages/cli/src/test-support.ts";
import { createShiftableClock } from "../../packages/worker/src/chaos/world.ts";
import { compileErrors, markdownSnippets, type Snippet } from "./typed-calls-lib.ts";

const root = path.resolve(import.meta.dirname, "..", "..");

function readmeWorkflow(): Snippet {
  const [first] = markdownSnippets(
    "README.md",
    readFileSync(path.join(root, "README.md"), "utf8"),
  ).filter((snippet) => snippet.text.includes("defineWorkflow("));
  if (first === undefined) {
    throw new Error("the README shows no workflow");
  }
  return first;
}

function load(snippet: Snippet): WorkflowModule {
  const { outputText } = ts.transpileModule(snippet.text, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exported: Record<string, unknown> = {};
  const required = (name: string): unknown => {
    if (name !== "@dee/core") {
      throw new Error(`the README workflow imports ${name}`);
    }
    return core;
  };
  const evaluate = compileFunction(outputText, ["exports", "require"]) as (
    target: Record<string, unknown>,
    resolve: (name: string) => unknown,
  ) => void;
  evaluate(exported, required);
  return toWorkflowModule(exported, "README.md");
}

describe("the workflow at the top of the README", () => {
  let current: TestEnvironment | undefined;

  afterEach(async () => {
    await current?.close();
    current = undefined;
  });

  it("has at most 15 lines of code and comes before the first section", () => {
    const snippet = readmeWorkflow();
    const readme = readFileSync(path.join(root, "README.md"), "utf8").split("\n");
    expect(
      snippet.text.split("\n").filter((line) => line.trim() !== "").length,
    ).toBeLessThanOrEqual(15);
    expect(snippet.line).toBeLessThan(readme.findIndex((line) => line.startsWith("## ")));
  });

  it("compiles as it is printed, and a wrong input to its step would not", () => {
    const snippet = readmeWorkflow();
    const wrong = snippet.text.replace("ctx.step(charge, input)", 'ctx.step(charge, "all")');
    expect(wrong).not.toBe(snippet.text);
    expect(compileErrors(snippet)).toEqual([]);
    expect(compileErrors({ ...snippet, text: wrong })).not.toEqual([]);
  }, 60_000);

  it("waits for its signal, sleeps a minute and charges", async () => {
    const clock = createShiftableClock();
    current = await startTestEnvironment(load(readmeWorkflow()), { clock });
    const { client } = current.environment;
    const runId = await client.start("order", { cents: 500 });
    await client.signal(runId, "approval", { approved: true });
    await expect
      .poll(async () =>
        (await client.history(runId)).some((item) => item.event.type === "timer_started"),
      )
      .toBe(true);
    expect((await client.describe(runId)).status).toBe("RUNNING");

    clock.shift(60_001);

    const closed = await client.waitForClose(runId);
    expect(closed.status).toBe("COMPLETED");
    expect(closed.result).toBe("charged 500 cents");
  });

  it("ends without a charge when the approval is refused", async () => {
    current = await startTestEnvironment(load(readmeWorkflow()));
    const { client } = current.environment;
    const runId = await client.start("order", { cents: 500 });
    await client.signal(runId, "approval", { approved: false });

    const closed = await client.waitForClose(runId);
    expect(closed.status).toBe("COMPLETED");
    expect(closed.result).toBe("rejected");
    const types = (await client.history(runId)).map((item) => item.event.type);
    expect(types).not.toContain("step_scheduled");
    expect(types).not.toContain("timer_started");
  });
});
