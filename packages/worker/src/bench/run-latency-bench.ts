import { DEFAULT_ENGINE_BENCHMARK_CONFIG } from "./engine-bench.ts";
import { formatLatencyMarkdown, runLatencyBenchmark } from "./latency-bench.ts";

const delays = (process.env["BENCH_LATENCY_DELAYS_MS"] ?? "0,1,2,5").split(",").map(Number);
const rows = await runLatencyBenchmark({
  oneWayDelaysMs: [undefined, ...delays],
  repetitions: Number(process.env["BENCH_LATENCY_REPETITIONS"] ?? "5"),
  engine: {
    ...DEFAULT_ENGINE_BENCHMARK_CONFIG,
    runs: Number(process.env["BENCH_RUNS"] ?? DEFAULT_ENGINE_BENCHMARK_CONFIG.runs),
    poolSize: Number(process.env["BENCH_POOL_SIZE"] ?? DEFAULT_ENGINE_BENCHMARK_CONFIG.poolSize),
  },
});
process.stdout.write(formatLatencyMarkdown(rows));
