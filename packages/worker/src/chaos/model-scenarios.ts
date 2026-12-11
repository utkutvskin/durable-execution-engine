import { createJanitor, createPool, type Pool } from "@dee/core";
import { startEngineRuns, startEngines } from "./engine-kit.ts";
import { startFaultProxy, type FaultProxy } from "./fault-proxy.ts";
import { FAMILY_SIZE, createModelFlow } from "./model-flow.ts";
import type { RepetitionContext, ScenarioBody, ScenarioOutcome } from "./scenarios.ts";
import {
  createShiftableClock,
  databaseTarget,
  proxiedEnv,
  settleOver,
  whenStuckOver,
  type ChaosViolation,
  type ChaosWorld,
  type WorkerGroup,
  type Workload,
} from "./world.ts";

const NEVER_QUARANTINE = 50;
const STEP_FAULT_BUDGET = 8;

interface FaultyFleet {
  readonly pool: Pool;
  readonly engines: WorkerGroup;
  readonly poolErrors: readonly Error[];
  faults(): number;
  injectFault(): void;
  whenStuck(runIds: () => Promise<readonly string[]>): () => Promise<void>;
  settle(runIds: () => Promise<readonly string[]>): Promise<boolean>;
  stop(): Promise<void>;
}

function injectInto(proxy: FaultProxy, random: () => number): void {
  const kind = Math.floor(random() * 3);
  if (kind === 0) {
    proxy.sever();
  } else if (kind === 1) {
    proxy.refuseNext(2);
    proxy.sever();
  } else {
    proxy.dropResponseToNextCommits(1);
  }
}

async function startFaultyFleet(
  world: ChaosWorld,
  context: RepetitionContext,
): Promise<FaultyFleet> {
  const clock = createShiftableClock();
  const target = databaseTarget();
  const proxy = await startFaultProxy(target.host, target.port);
  const poolErrors: Error[] = [];
  const pool = createPool(proxiedEnv(proxy.port), {
    schema: world.database.schema,
    max: 6,
    onError: (error) => poolErrors.push(error),
  });
  const janitor = createJanitor(world.database.pool, {
    clock,
    poisonThreshold: NEVER_QUARANTINE,
  });
  const recover = async (): Promise<void> => {
    clock.shift(60_000);
    await janitor.reclaimOrphanedLeases();
  };
  let stepFaults = 0;
  let callFaults = 0;
  const engines = startEngines({
    pool,
    queueName: context.queueName,
    count: 2,
    concurrency: 2,
    visibilityTimeoutMs: 30_000,
    clock,
    flow: createModelFlow,
    hooks: {
      onCheckpoint: async () => {
        if (stepFaults >= STEP_FAULT_BUDGET || (stepFaults > 0 && context.random() > 0.4)) {
          return;
        }
        stepFaults += 1;
        injectInto(proxy, context.random);
        await Promise.resolve();
      },
    },
  });
  return {
    pool,
    engines,
    poolErrors,
    faults: () => stepFaults + callFaults,
    injectFault(): void {
      callFaults += 1;
      injectInto(proxy, context.random);
    },
    whenStuck: (runIds) => whenStuckOver(world, runIds, 20, recover),
    settle: (runIds) => settleOver(world, runIds, whenStuckOver(world, runIds, 20, recover)),
    async stop(): Promise<void> {
      await engines.stop();
      await pool.end();
      await proxy.close();
    },
  };
}

async function runIdsWhere(
  world: ChaosWorld,
  column: string,
  ids: readonly string[],
): Promise<string[]> {
  const rows = await world.database.pool.query<{ id: string }>(
    `select id from workflow_runs where ${column} = any($1::uuid[]) order by id`,
    [[...ids]],
  );
  return rows.rows.map((row) => row.id);
}

function outcome(
  fleet: FaultyFleet,
  workload: Workload,
  converged: boolean,
  violations: readonly ChaosViolation[],
  extraFaults = 0,
): ScenarioOutcome {
  return {
    workload,
    converged,
    faults: fleet.faults() + extraFaults,
    survivedErrors: fleet.engines.errors.length + fleet.poolErrors.length,
    violations,
  };
}

/**
 * Parents that fan out to child workflows while connections die under
 * them. Every child's result must reach its parent once.
 */
export const childWorkflows: ScenarioBody = {
  name: "child-workflows",
  title: "Child workflows under connection faults",
  injection: `Four parents each start ${String(FAMILY_SIZE)} children at once and add up their results, through a TCP proxy that destroys connections, refuses reconnects or swallows the answer to a commit at the start of step attempts. Every child must complete, and its result must reach its parent once.`,
  fidelity:
    "Real engines start and close real child runs; the faults are the proxy's, so Postgres itself keeps running and a child closes in the same transaction that records its outcome in the parent.",
  async run(world, context) {
    const parents = await startEngineRuns(world, context.queueName, 4, {
      workflowType: "family",
      input: (index) => ({ value: index + 1 }),
      expected: (index) => 2 * (FAMILY_SIZE * (index + 1) + (FAMILY_SIZE * (FAMILY_SIZE - 1)) / 2),
    });
    const fleet = await startFaultyFleet(world, context);
    const family = async (): Promise<readonly string[]> => [
      ...parents.runIds,
      ...(await runIdsWhere(world, "parent_run_id", parents.runIds)),
    ];
    const converged = await fleet.settle(family);
    await fleet.stop();
    const children = await world.database.pool.query<{ id: string; value: number }>(
      "select id, (input->>'value')::int as value from workflow_runs where parent_run_id = any($1::uuid[])",
      [[...parents.runIds]],
    );
    const violations: ChaosViolation[] = [];
    if (children.rows.length !== parents.runIds.length * FAMILY_SIZE) {
      violations.push({
        check: "children-started",
        runId: null,
        detail: `${String(children.rows.length)} children started for ${String(parents.runIds.length)} parents of ${String(FAMILY_SIZE)}`,
      });
    }
    const workload: Workload = {
      runIds: [...parents.runIds, ...children.rows.map((row) => row.id)],
      taskIds: parents.taskIds,
      expectedResults: new Map([
        ...parents.expectedResults,
        ...children.rows.map((row) => [row.id, row.value * 2] as const),
      ]),
    };
    return outcome(fleet, workload, converged, violations);
  },
};
