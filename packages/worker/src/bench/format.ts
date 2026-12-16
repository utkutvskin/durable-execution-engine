import type { LatencySummary } from "./stats.ts";
import type { BenchmarkResult } from "./harness.ts";
import type { EngineBenchmarkResult } from "./engine-bench.ts";

function fixed(value: number, digits = 1): string {
  return value.toFixed(digits);
}

function latencyRow(label: string, latency: LatencySummary): string {
  return `| ${label} | ${fixed(latency.p50Ms)} | ${fixed(latency.p95Ms)} | ${fixed(latency.p99Ms)} | ${fixed(latency.maxMs)} |`;
}

/**
 * Renders one benchmark result as markdown tables: the configuration, the
 * throughput of each phase and the latency percentiles.
 */
export function formatBenchmarkMarkdown(result: BenchmarkResult): string {
  const { config, start, endToEnd, append } = result;
  return [
    "| Setting | Value |",
    "| --- | ---: |",
    `| Runs | ${String(config.runs)} |`,
    `| Steps per run | ${String(config.stepsPerRun)} |`,
    `| Workers x concurrency | ${String(config.workers)} x ${String(config.workerConcurrency)} |`,
    `| Pool size | ${String(config.poolSize)} |`,
    `| Start concurrency | ${String(config.startConcurrency)} |`,
    `| Append batch size | ${String(config.appendBatchSize)} |`,
    "",
    "| Throughput | Count | Elapsed (ms) | Per second |",
    "| --- | ---: | ---: | ---: |",
    `| Runs started | ${String(start.runs)} | ${fixed(start.elapsedMs, 0)} | ${fixed(start.runsPerSecond)} |`,
    `| Runs completed end to end | ${String(endToEnd.runs)} | ${fixed(endToEnd.elapsedMs, 0)} | ${fixed(endToEnd.runsPerSecond)} |`,
    `| Steps completed | ${String(endToEnd.steps)} | ${fixed(endToEnd.elapsedMs, 0)} | ${fixed(endToEnd.stepsPerSecond)} |`,
    `| Events appended | ${String(append.events)} | ${fixed(append.elapsedMs, 0)} | ${fixed(append.eventsPerSecond)} |`,
    "",
    "| Latency (ms) | p50 | p95 | p99 | max |",
    "| --- | ---: | ---: | ---: | ---: |",
    latencyRow("Start a run", start.latency),
    latencyRow("Run end to end", endToEnd.latency),
    latencyRow(`Append ${String(config.appendBatchSize)} events`, append.latency),
  ].join("\n");
}

/**
 * Renders one engine path benchmark as markdown tables: the configuration,
 * the throughput next to the statements per run, and the latency
 * percentiles of a start call and of a run end to end.
 */
export function formatEngineBenchmarkMarkdown(result: EngineBenchmarkResult): string {
  const { config, statements } = result;
  return [
    "| Setting | Value |",
    "| --- | ---: |",
    `| Path | engine (run service and \`startEngine\`) |`,
    `| Runs | ${String(config.runs)} |`,
    `| Steps per run | ${String(config.stepsPerRun)} |`,
    `| Engines x concurrency | ${String(config.engines)} x ${String(config.engineConcurrency)} |`,
    `| Pool size | ${String(config.poolSize)} |`,
    `| Start concurrency | ${String(config.startConcurrency)} |`,
    "",
    "| Throughput | Count | Elapsed (ms) | Per second |",
    "| --- | ---: | ---: | ---: |",
    `| Runs completed | ${String(result.runs)} | ${fixed(result.elapsedMs, 0)} | ${fixed(result.runsPerSecond)} |`,
    `| Steps completed | ${String(result.steps)} | ${fixed(result.elapsedMs, 0)} | ${fixed(result.stepsPerSecond)} |`,
    "",
    "| Statements | Total | Per run |",
    "| --- | ---: | ---: |",
    `| All | ${String(statements.total)} | ${fixed(statements.perRun)} |`,
    `| Without polls | ${String(statements.total - statements.polls)} | ${fixed(statements.perRunWithoutPolls)} |`,
    "",
    "| Latency (ms) | p50 | p95 | p99 | max |",
    "| --- | ---: | ---: | ---: | ---: |",
    latencyRow("Start a run", result.start),
    latencyRow("Run end to end", result.latency),
  ].join("\n");
}
