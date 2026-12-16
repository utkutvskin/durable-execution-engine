import { describe, expect, it } from "vitest";
import {
  DEFAULT_ENGINE_BENCHMARK_CONFIG,
  runEngineBenchmark,
  totalStatements,
  type EngineBenchmarkConfig,
} from "./engine-bench.ts";

const SMALL: EngineBenchmarkConfig = {
  ...DEFAULT_ENGINE_BENCHMARK_CONFIG,
  runs: 12,
  stepsPerRun: 3,
  engines: 2,
  engineConcurrency: 2,
  poolSize: 10,
  startConcurrency: 4,
  timeoutMs: 60_000,
};

describe("runEngineBenchmark", () => {
  it("completes every run through the run service and the engine", async () => {
    const result = await runEngineBenchmark(SMALL);

    expect(result.runs).toBe(12);
    expect(result.steps).toBe(36);
    expect(result.start.count).toBe(12);
    expect(result.latency.count).toBe(12);
    expect(result.runsPerSecond).toBeGreaterThan(0);
    expect(result.stepsPerSecond).toBeCloseTo(result.runsPerSecond * 3, 6);
  });

  it("counts the statements of the engine path and divides them over the runs", async () => {
    const result = await runEngineBenchmark(SMALL);

    expect(result.statements.total).toBeGreaterThan(result.statements.polls);
    expect(result.statements.perRun).toBeCloseTo(result.statements.total / 12, 6);
    expect(result.statements.perRunWithoutPolls).toBeLessThan(result.statements.perRun);
    expect(result.statements.perRunWithoutPolls).toBeGreaterThan(10);
  });

  it("orders the latency percentiles of a run", async () => {
    const { latency, start } = await runEngineBenchmark(SMALL);

    expect(latency.p50Ms).toBeLessThanOrEqual(latency.p95Ms);
    expect(latency.p95Ms).toBeLessThanOrEqual(latency.p99Ms);
    expect(latency.p99Ms).toBeLessThanOrEqual(latency.maxMs);
    expect(start.p50Ms).toBeLessThanOrEqual(latency.p50Ms);
  });
});

describe("totalStatements", () => {
  it("separates the polls from the statements of the runs", () => {
    const totals = totalStatements(
      [
        "with lanes as (select 1)",
        "select scope, namespace_id, run_id from pauses where true",
        "select recorded from record_step_result($1)",
        "select id from insert_run($1)",
      ],
      2,
    );

    expect(totals).toEqual({ total: 4, polls: 2, perRun: 2, perRunWithoutPolls: 1 });
  });

  it("reports zero per run when no run was measured", () => {
    expect(totalStatements(["select 1"], 0)).toEqual({
      total: 1,
      polls: 0,
      perRun: 0,
      perRunWithoutPolls: 0,
    });
  });
});
