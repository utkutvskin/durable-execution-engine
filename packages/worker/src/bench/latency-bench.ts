import { performance } from "node:perf_hooks";
import { createPool, type DatabaseUrlEnv } from "@dee/core";
import { databaseTarget, proxiedEnv } from "../chaos/world.ts";
import {
  runEngineBenchmark,
  type EngineBenchmarkConfig,
  type EngineBenchmarkResult,
} from "./engine-bench.ts";
import { startLatencyProxyThread } from "./latency-proxy.ts";
import { summarizeLatencies } from "./stats.ts";

const ROUND_TRIP_PROBES = 100;

/**
 * The engine benchmark at one distance from the database. `oneWayDelayMs` is
 * what the proxy adds in each direction, `undefined` for a direct connection.
 * `roundTripMs` is the measured median of a `select 1` on an idle connection,
 * the figure to compare with a real deployment.
 */
export interface LatencyBenchmarkRow {
  readonly oneWayDelayMs: number | undefined;
  readonly roundTripMs: number;
  readonly result: EngineBenchmarkResult;
}

/**
 * What `runLatencyBenchmark` measures: the engine benchmark `config` at each
 * of `oneWayDelaysMs`, `repetitions` times, keeping the median of each figure.
 */
export interface LatencyBenchmarkConfig {
  readonly oneWayDelaysMs: readonly (number | undefined)[];
  readonly repetitions: number;
  readonly engine: EngineBenchmarkConfig;
}

async function measureRoundTrip(env: DatabaseUrlEnv): Promise<number> {
  const pool = createPool(env, { max: 1 });
  try {
    await pool.query("select 1");
    const samples: number[] = [];
    for (let probe = 0; probe < ROUND_TRIP_PROBES; probe += 1) {
      const began = performance.now();
      await pool.query("select 1");
      samples.push(performance.now() - began);
    }
    return summarizeLatencies(samples).p50Ms;
  } finally {
    await pool.end();
  }
}

/**
 * Runs the engine benchmark once at one distance from the database.
 */
export async function measureAtLatency(
  oneWayDelayMs: number | undefined,
  engine: EngineBenchmarkConfig,
): Promise<LatencyBenchmarkRow> {
  if (oneWayDelayMs === undefined) {
    const { url } = databaseTarget();
    const roundTripMs = await measureRoundTrip({ DATABASE_URL: url.toString() });
    return { oneWayDelayMs, roundTripMs, result: await runEngineBenchmark(engine) };
  }
  const { host, port } = databaseTarget();
  const proxy = await startLatencyProxyThread({ host, port, oneWayDelayMs });
  try {
    const env = proxiedEnv(proxy.port);
    const roundTripMs = await measureRoundTrip(env);
    return { oneWayDelayMs, roundTripMs, result: await runEngineBenchmark(engine, env) };
  } finally {
    await proxy.close();
  }
}

/**
 * Runs the engine benchmark at every distance in turn, `repetitions` times
 * over, so a drift of the machine reaches every distance alike. Returns the
 * rows in the order they were measured.
 */
export async function runLatencyBenchmark(
  config: LatencyBenchmarkConfig,
): Promise<readonly LatencyBenchmarkRow[]> {
  const rows: LatencyBenchmarkRow[] = [];
  for (let repetition = 0; repetition < config.repetitions; repetition += 1) {
    for (const oneWayDelayMs of config.oneWayDelaysMs) {
      rows.push(await measureAtLatency(oneWayDelayMs, config.engine));
    }
  }
  return rows;
}

function median(values: readonly number[]): number {
  return summarizeLatencies(values).p50Ms;
}

/**
 * Renders the rows of `runLatencyBenchmark` as a markdown table with one line
 * per distance: the median of each figure over the repetitions, and the
 * lowest and highest runs per second.
 */
export function formatLatencyMarkdown(rows: readonly LatencyBenchmarkRow[]): string {
  const delays = [...new Set(rows.map((row) => row.oneWayDelayMs))];
  const lines = delays.map((oneWayDelayMs) => {
    const group = rows.filter((row) => row.oneWayDelayMs === oneWayDelayMs);
    const rates = group.map((row) => row.result.runsPerSecond);
    const cells = [
      oneWayDelayMs === undefined ? "none (direct)" : `${String(oneWayDelayMs)} ms`,
      median(group.map((row) => row.roundTripMs)).toFixed(2),
      median(rates).toFixed(1),
      `${Math.min(...rates).toFixed(1)} to ${Math.max(...rates).toFixed(1)}`,
      median(group.map((row) => row.result.statements.perRunWithoutPolls)).toFixed(1),
      median(group.map((row) => row.result.start.p50Ms)).toFixed(1),
      median(group.map((row) => row.result.latency.p50Ms)).toFixed(0),
      median(group.map((row) => row.result.latency.p95Ms)).toFixed(0),
    ];
    return `| ${cells.join(" | ")} |`;
  });
  return [
    "| Added delay, each way | Round trip p50 (ms) | Runs/s | Range | Statements per run | Start p50 (ms) | End to end p50 (ms) | End to end p95 (ms) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...lines,
    "",
  ].join("\n");
}
