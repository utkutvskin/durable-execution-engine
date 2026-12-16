import { describe, expect, it } from "vitest";
import { DEFAULT_ENGINE_BENCHMARK_CONFIG, type EngineBenchmarkResult } from "./engine-bench.ts";
import { formatEngineBenchmarkMarkdown } from "./format.ts";

const latency = { count: 400, minMs: 5, meanMs: 12, p50Ms: 10, p95Ms: 20, p99Ms: 30, maxMs: 40 };

const result: EngineBenchmarkResult = {
  config: DEFAULT_ENGINE_BENCHMARK_CONFIG,
  runs: 400,
  steps: 1200,
  elapsedMs: 4_800,
  runsPerSecond: 83.33,
  stepsPerSecond: 250,
  start: latency,
  latency: { ...latency, p50Ms: 4_100 },
  statements: { total: 23_800, polls: 2_700, perRun: 59.5, perRunWithoutPolls: 52.75 },
};

describe("formatEngineBenchmarkMarkdown", () => {
  it("prints the statements per run next to the throughput", () => {
    const markdown = formatEngineBenchmarkMarkdown(result);

    expect(markdown).toContain("| Runs completed | 400 | 4800 | 83.3 |");
    expect(markdown).toContain("| Steps completed | 1200 | 4800 | 250.0 |");
    expect(markdown).toContain("| All | 23800 | 59.5 |");
    expect(markdown).toContain("| Without polls | 21100 | 52.8 |");
  });

  it("names the engine path and its configuration", () => {
    const markdown = formatEngineBenchmarkMarkdown(result);

    expect(markdown).toContain("| Path | engine (run service and `startEngine`) |");
    expect(markdown).toContain("| Engines x concurrency | 2 x 8 |");
    expect(markdown).toContain("| Run end to end | 4100.0 | 20.0 | 30.0 | 40.0 |");
  });
});
