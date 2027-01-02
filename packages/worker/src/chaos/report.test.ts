import { describe, expect, it } from "vitest";
import { renderChaosReport } from "./report.ts";
import { SCENARIOS, type RepetitionResult } from "./scenarios.ts";

function result(
  scenario: RepetitionResult["scenario"],
  repetition: number,
  runtime: RepetitionResult["runtime"] = "recorder",
): RepetitionResult {
  return {
    scenario,
    runtime,
    repetition,
    seed: 1000 + repetition,
    durationMs: 10 + repetition,
    runs: 4,
    tasks: 4,
    faults: 2,
    survivedErrors: 1,
    redeliveries: 5,
    violations: [],
  };
}

describe("chaos report", () => {
  const clean = SCENARIOS.flatMap((scenario) =>
    Array.from({ length: 3 }, (_, repetition) =>
      result(scenario.name, repetition, scenario.runtime),
    ),
  );

  it("states the totals and says no violation was found", () => {
    const text = renderChaosReport(SCENARIOS, clean);
    expect(text).toContain("72 repetitions across 24 scenario runs, 0 invariant violations.");
    expect(text).toContain("## Violations\n\nNone.");
  });

  it("has one table row per scenario with its sums", () => {
    const text = renderChaosReport(SCENARIOS, clean);
    expect(text).toContain("| Worker kill | 3 | 12 | 6 | 15 | 3 | 0 | 12 ms |");
    expect(text).toContain("| Network latency | 3 | 12 | 6 | 15 | 3 | 0 | 12 ms |");
  });

  it("lists every violation with its scenario, seed and check", () => {
    const broken: RepetitionResult = {
      ...result("slow-disk", 4),
      violations: [{ check: "task-not-lost", runId: "run-1", detail: "task | gone" }],
    };
    const text = renderChaosReport(SCENARIOS, [...clean, broken]);
    expect(text).toContain("73 repetitions across 24 scenario runs, 1 invariant violations.");
    expect(text).toContain("| slow-disk | 4 | 1004 | task-not-lost | run-1 | task \\| gone |");
  });

  it("names as left out of the workloads only features without a scenario", () => {
    const text = renderChaosReport(SCENARIOS, clean);
    const leftOut = [
      ...text.matchAll(/([^.\n]+?) (?:is|are) not part of the chaos workloads/g),
    ].map((match) => match[1]?.trim());
    expect(leftOut).toEqual(["Compaction"]);
    const names: readonly string[] = SCENARIOS.map((scenario) => scenario.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "child-workflows",
        "continue-as-new",
        "updates",
        "external-events",
        "reset",
      ]),
    );
    expect(names.filter((name) => name.includes("compact"))).toEqual([]);
  });

  it("describes every invariant and every scenario", () => {
    const text = renderChaosReport(SCENARIOS, clean);
    for (const name of [
      "run-terminal-or-advancing",
      "task-not-lost",
      "step-result-written-once",
      "step-result-scheduled",
      "projection-consistent",
      "timer-fired-once",
      "closed-run-timers-settled",
      "concurrency-limit-held",
      "child-result-delivered-once",
      "update-completed-once",
      "event-delivered-once",
      "chain-continued-once",
      "reset-cut-respected",
    ]) {
      expect(text).toContain(`\`${name}\``);
    }
    for (const scenario of SCENARIOS) {
      expect(text).toContain(`### ${scenario.title}`);
    }
  });
});
