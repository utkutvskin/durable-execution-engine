import { describe, expect, it } from "vitest";
import { DEFAULT_ENGINE_BENCHMARK_CONFIG } from "./engine-bench.ts";
import {
  formatLatencyMarkdown,
  runLatencyBenchmark,
  type LatencyBenchmarkRow,
} from "./latency-bench.ts";

const ENGINE = {
  ...DEFAULT_ENGINE_BENCHMARK_CONFIG,
  runs: 4,
  engines: 1,
  engineConcurrency: 2,
  poolSize: 8,
  startConcurrency: 2,
};

function row(
  oneWayDelayMs: number | undefined,
  roundTripMs: number,
  runsPerSecond: number,
): LatencyBenchmarkRow {
  const latency = { count: 4, minMs: 1, meanMs: 2, p50Ms: 20, p95Ms: 30, p99Ms: 40, maxMs: 50 };
  return {
    oneWayDelayMs,
    roundTripMs,
    result: {
      config: ENGINE,
      runs: 4,
      steps: 12,
      elapsedMs: 100,
      runsPerSecond,
      stepsPerSecond: runsPerSecond * 3,
      start: latency,
      latency,
      statements: { total: 160, polls: 20, perRun: 40, perRunWithoutPolls: 35 },
    },
  };
}

describe("runLatencyBenchmark", () => {
  it("completes the engine benchmark directly and through a proxy that adds at least its delay to a round trip", async () => {
    const rows = await runLatencyBenchmark({
      oneWayDelaysMs: [undefined, 3],
      repetitions: 1,
      engine: ENGINE,
    });

    expect(rows.map((measured) => measured.oneWayDelayMs)).toEqual([undefined, 3]);
    expect(rows.map((measured) => measured.result.latency.count)).toEqual([4, 4]);
    expect(rows[1]?.roundTripMs).toBeGreaterThanOrEqual(5);
    expect(rows[1]?.result.start.minMs).toBeGreaterThanOrEqual(5);
  });
});

describe("formatLatencyMarkdown", () => {
  it("prints one line per distance with the median and the range over the repetitions", () => {
    const markdown = formatLatencyMarkdown([
      row(undefined, 0.2, 90),
      row(2, 4.4, 30),
      row(undefined, 0.3, 80),
      row(2, 4.6, 40),
      row(undefined, 0.4, 85),
      row(2, 4.5, 35),
    ]);

    expect(markdown.split("\n").slice(2, 4)).toEqual([
      "| none (direct) | 0.30 | 85.0 | 80.0 to 90.0 | 35.0 | 20.0 | 20 | 30 |",
      "| 2 ms | 4.50 | 35.0 | 30.0 to 40.0 | 35.0 | 20.0 | 20 | 30 |",
    ]);
  });
});
