import {
  DEFAULT_ENGINE_BENCHMARK_CONFIG,
  runEngineBenchmark,
  type EngineBenchmarkConfig,
} from "./engine-bench.ts";
import { formatEngineBenchmarkMarkdown } from "./format.ts";

const NUMERIC_KEYS = [
  "runs",
  "stepsPerRun",
  "engines",
  "engineConcurrency",
  "poolSize",
  "startConcurrency",
  "timeoutMs",
] as const satisfies readonly (keyof EngineBenchmarkConfig)[];

function readConfig(env: NodeJS.ProcessEnv): EngineBenchmarkConfig {
  const overrides: Partial<Record<keyof EngineBenchmarkConfig, number>> = {};
  for (const key of NUMERIC_KEYS) {
    const raw = env[`BENCH_${key.replaceAll(/([A-Z])/g, "_$1").toUpperCase()}`];
    if (raw !== undefined) {
      overrides[key] = Number(raw);
    }
  }
  return { ...DEFAULT_ENGINE_BENCHMARK_CONFIG, ...overrides };
}

const result = await runEngineBenchmark(readConfig(process.env));
process.stdout.write(`${formatEngineBenchmarkMarkdown(result)}\n`);
