import { performance } from "node:perf_hooks";
import { createPool, defineStep, defineWorkflow, type DatabaseUrlEnv, type Pool } from "@dee/core";
import { createRunService } from "../../../api/src/internal.ts";
import { createCountingPool } from "../../../core/src/db/statement-counter.ts";
import { createIsolatedDatabase } from "../../../core/src/db/test-harness.ts";
import { startEngine, type Engine } from "../engine/runtime.ts";
import { perSecond, summarizeLatencies, type LatencySummary } from "./stats.ts";

/**
 * The statements an engine sends while it polls for work: the dequeue and
 * the pause read before it. They are sent whether or not a run is waiting,
 * so a statement count per run is given with and without them.
 */
export const POLL_STATEMENT = /^(with lanes as|select scope, namespace_id, run_id from pauses)/;

/**
 * Knobs of one engine path benchmark. `runs` workflows of `stepsPerRun`
 * sequential steps are started through the run service, `startConcurrency`
 * at a time, while `engines` engines with `engineConcurrency` workflow tasks
 * and as many step tasks in flight each drain them. `poolSize` is the
 * connection pool all of them share. The benchmark fails when the runs have
 * not all completed `timeoutMs` after the first start.
 */
export interface EngineBenchmarkConfig {
  readonly runs: number;
  readonly stepsPerRun: number;
  readonly engines: number;
  readonly engineConcurrency: number;
  readonly poolSize: number;
  readonly startConcurrency: number;
  readonly timeoutMs: number;
}

/**
 * The defaults used for the engine path figures in `docs/BENCHMARKS.md`.
 */
export const DEFAULT_ENGINE_BENCHMARK_CONFIG: EngineBenchmarkConfig = {
  runs: 400,
  stepsPerRun: 3,
  engines: 2,
  engineConcurrency: 8,
  poolSize: 20,
  startConcurrency: 16,
  timeoutMs: 300_000,
};

/**
 * The statements the engine path sent over the whole benchmark, and per
 * run: `total` counts every statement, `polls` the ones `POLL_STATEMENT`
 * matches.
 */
export interface StatementTotals {
  readonly total: number;
  readonly polls: number;
  readonly perRun: number;
  readonly perRunWithoutPolls: number;
}

/**
 * What one engine path benchmark measured. A run's latency is the time from
 * its start call to the decision that completed it; `start` is the latency
 * of the start call alone.
 */
export interface EngineBenchmarkResult {
  readonly config: EngineBenchmarkConfig;
  readonly runs: number;
  readonly steps: number;
  readonly elapsedMs: number;
  readonly runsPerSecond: number;
  readonly stepsPerSecond: number;
  readonly start: LatencySummary;
  readonly latency: LatencySummary;
  readonly statements: StatementTotals;
}

const WORKFLOW_TYPE = "bench-engine";
const STEP_TYPE = "bench-engine-step";

function benchDefinitions(stepsPerRun: number): {
  readonly step: ReturnType<typeof defineStep<{ n: number }, number>>;
  readonly workflow: ReturnType<typeof defineWorkflow<number, number>>;
} {
  const step = defineStep<{ n: number }, number>(STEP_TYPE, {
    handler: ({ n }) => Promise.resolve(n + 1),
  });
  const workflow = defineWorkflow(WORKFLOW_TYPE, async (ctx, value: number) => {
    let current = value;
    for (let index = 0; index < stepsPerRun; index += 1) {
      current = await ctx.step<number>(STEP_TYPE, { n: current });
    }
    return current;
  });
  return { step, workflow };
}

async function runLanes(
  total: number,
  concurrency: number,
  work: (index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(concurrency, total) }, async () => {
    while (next < total) {
      const index = next;
      next += 1;
      await work(index);
    }
  });
  await Promise.all(lanes);
}

/**
 * Counts the statements of `statements` and divides them over `runs`.
 */
export function totalStatements(statements: readonly string[], runs: number): StatementTotals {
  const polls = statements.filter((sql) => POLL_STATEMENT.test(sql)).length;
  return {
    total: statements.length,
    polls,
    perRun: runs === 0 ? 0 : statements.length / runs,
    perRunWithoutPolls: runs === 0 ? 0 : (statements.length - polls) / runs,
  };
}

async function measure(
  pool: Pool,
  namespaceId: string,
  config: EngineBenchmarkConfig,
): Promise<EngineBenchmarkResult> {
  const counting = createCountingPool(pool);
  const { step, workflow } = benchDefinitions(config.stepsPerRun);
  const submittedAt = new Map<string, number>();
  const completedAt = new Map<string, number>();
  const startLatencies: number[] = [];
  let signalDone: () => void = () => undefined;
  const allDone = new Promise<void>((resolve) => {
    signalDone = resolve;
  });
  const engines: Engine[] = [];
  const began = performance.now();
  try {
    for (let index = 0; index < config.engines; index += 1) {
      engines.push(
        startEngine({
          pool: counting.pool,
          workflows: [workflow],
          steps: [step],
          concurrency: config.engineConcurrency,
          pollIntervalMs: 10,
          onDecision: (report) => {
            if (report.outcome !== "completed" || completedAt.has(report.runId)) {
              return;
            }
            completedAt.set(report.runId, performance.now());
            if (completedAt.size === config.runs) {
              signalDone();
            }
          },
        }),
      );
    }
    const service = createRunService(counting.pool, { queueName: engines[0]?.queueName ?? "" });
    await runLanes(config.runs, config.startConcurrency, async (index) => {
      const submitted = performance.now();
      const started = await service.startRun(namespaceId, {
        workflowType: WORKFLOW_TYPE,
        input: index,
      });
      startLatencies.push(performance.now() - submitted);
      submittedAt.set(started.run.runId, submitted);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`the benchmark runs did not complete in ${String(config.timeoutMs)} ms`));
      }, config.timeoutMs);
    });
    try {
      await Promise.race([allDone, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await Promise.all(engines.map((engine) => engine.stop()));
  }
  const elapsedMs = Math.max(...completedAt.values()) - began;
  const latencies = [...submittedAt.entries()].map(
    ([runId, submitted]) => (completedAt.get(runId) ?? submitted) - submitted,
  );
  const steps = config.runs * config.stepsPerRun;
  return {
    config,
    runs: config.runs,
    steps,
    elapsedMs,
    runsPerSecond: perSecond(config.runs, elapsedMs),
    stepsPerSecond: perSecond(steps, elapsedMs),
    start: summarizeLatencies(startLatencies),
    latency: summarizeLatencies(latencies),
    statements: totalStatements(counting.statements, config.runs),
  };
}

/**
 * Runs the engine path benchmark against a fresh, migrated schema on the
 * database `env` names (`process.env` unless given), and drops the schema afterwards. Every
 * run goes through what a deployment runs: `createRunService().startRun`,
 * then `startEngine` deciding and executing its steps.
 */
export async function runEngineBenchmark(
  config: EngineBenchmarkConfig = DEFAULT_ENGINE_BENCHMARK_CONFIG,
  env: DatabaseUrlEnv = process.env,
): Promise<EngineBenchmarkResult> {
  const database = await createIsolatedDatabase(env);
  const pool = createPool(env, {
    schema: database.schema,
    max: config.poolSize,
    idleTimeoutMillis: 0,
  });
  try {
    const namespace = await pool.query<{ id: string }>(
      "insert into namespaces (name) values ('bench') returning id",
    );
    return await measure(pool, namespace.rows[0]?.id ?? "", config);
  } finally {
    await pool.end();
    await database.close();
  }
}
