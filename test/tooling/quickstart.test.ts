import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  README_CLONE_URL,
  extractQuickStart,
  fillRunId,
  parseRunId,
  parseStatus,
  planQuickStart,
} from "../../scripts/quickstart-lib.mjs";

const README = await readFile(new URL("../../README.md", import.meta.url), "utf8");

function synthetic(steps: string): string {
  return [
    "# title",
    "",
    "## Quick start",
    "",
    steps,
    "",
    "### With Docker",
    "",
    "```sh",
    "docker compose up",
    "```",
  ].join("\n");
}

describe("the README quick start", () => {
  it("has steps 1 to 5 with every command of their shell blocks", () => {
    const steps = extractQuickStart(README);
    expect(steps.map((step) => step.step)).toEqual([1, 2, 3, 4, 5]);
    expect(steps[0]?.commands[0]).toBe(`git clone ${README_CLONE_URL}`);
    expect(steps[1]?.commands).toHaveLength(1);
    expect(steps[1]?.commands[0]).toMatch(/^npx wf dev /);
    expect(steps[3]?.commands).toHaveLength(3);
    expect(steps[4]?.commands).toEqual(["npx wf example all"]);
  });

  it("joins continued lines, drops comments and ignores blocks after the section", () => {
    const steps = extractQuickStart(
      synthetic(
        [
          "**1. One**",
          "",
          "```sh",
          "# a comment",
          "npx wf run start hello \\",
          "  --wait",
          "",
          "echo two",
          "```",
          "",
          "**2. Two**",
          "",
          "```sh",
          "echo three",
          "```",
        ].join("\n"),
      ),
    );
    expect(steps).toEqual([
      { step: 1, title: "One", commands: ["npx wf run start hello --wait", "echo two"] },
      { step: 2, title: "Two", commands: ["echo three"] },
    ]);
  });

  it("clones the given source into the directory the GitHub address would give", () => {
    const plan = planQuickStart(extractQuickStart(README), { source: "/source" });
    expect(plan.clone[0]).toBe("git clone /source durable-execution-engine");
    expect(plan.clone[1]).toBe("cd durable-execution-engine");
    expect(plan.directory).toBe("durable-execution-engine");
    expect(plan.clone).toContain("pnpm install");
    expect(plan.crash.afterRestart.every((command) => command.includes("<runId>"))).toBe(true);
  });

  it("refuses a README whose quick start lost a step or the run id of step 4", () => {
    const steps = extractQuickStart(README);
    expect(() => planQuickStart(steps.slice(0, 4), { source: "/s" })).toThrow(
      "the quick start has steps 1, 2, 3, 4, the check expects 1 to 5",
    );
    const withoutRunId = steps.map((step) =>
      step.step === 4
        ? { ...step, commands: step.commands.map((c) => c.replace("<runId>", "abc")) }
        : step,
    );
    expect(() => planQuickStart(withoutRunId, { source: "/s" })).toThrow(/<runId>/);
  });

  it("reads the run id and the status that wf run prints", () => {
    const id = "a50358ba-f626-4498-80ba-12441a4ea4cd";
    expect(parseRunId(`npm warn something\n${id}\n`)).toBe(id);
    expect(() => parseRunId("error: no such workflow\n")).toThrow(/did not print a run id/);
    expect(parseStatus(`run        ${id}\nstatus     COMPLETED\n`)).toBe("COMPLETED");
    expect(parseStatus("no status here")).toBeUndefined();
    expect(fillRunId("npx wf run signal <runId> approval", id)).toBe(
      `npx wf run signal ${id} approval`,
    );
  });
});
