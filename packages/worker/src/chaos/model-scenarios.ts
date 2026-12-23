import { createRunService, type RunService } from "../../../api/src/internal.ts";
import { createPool, type Pool } from "@dee/core";
import { createJanitor, type ResetReceipt } from "@dee/core/internal";
import { startEngineRuns, startEngines } from "./engine-kit.ts";
import { startFaultProxy, type FaultProxy } from "./fault-proxy.ts";
import {
  FAMILY_SIZE,
  chainResult,
  createModelFlow,
  createModelRegistry,
  invoiceKey,
} from "./model-flow.ts";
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
const CALL_ATTEMPTS = 30;
const EVENT_BUFFER_MS = 24 * 60 * 60_000;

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

function pause(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function until(predicate: () => Promise<boolean>, deadlineMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return true;
    }
    await pause(5);
  }
  return false;
}

async function retried(
  attempt: (round: number) => Promise<unknown>,
  landed: () => Promise<boolean>,
): Promise<{ readonly delivered: boolean; readonly failures: number }> {
  let failures = 0;
  for (let round = 0; round < CALL_ATTEMPTS; round += 1) {
    try {
      await attempt(round);
      return { delivered: true, failures };
    } catch {
      failures += 1;
      if (await landed()) {
        return { delivered: true, failures };
      }
      await pause(10);
    }
  }
  return { delivered: false, failures };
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

/**
 * Continue-as-new chains of two to four runs under connection faults. Every
 * run hands over to one successor and the last one completes the chain.
 */
export const continueAsNew: ScenarioBody = {
  name: "continue-as-new",
  title: "Continue-as-new chains under connection faults",
  injection:
    "Six chains of two to four runs each run one step per run and continue as new, through the fault proxy at the start of step attempts. Every run but the last must end CONTINUED_AS_NEW with one successor, and the last must complete with the sum of the chain.",
  fidelity:
    "Real engines hand over real runs; a chain's runs share their first run id as in production. The faults are the proxy's.",
  async run(world, context) {
    const ends = (index: number): number => 2 + (index % 3);
    const heads = await startEngineRuns(world, context.queueName, 6, {
      workflowType: "chain",
      input: (index) => ({ round: 1, total: 0, end: ends(index) }),
      expected: (index) => chainResult(ends(index)),
    });
    const fleet = await startFaultyFleet(world, context);
    const chains = (): Promise<readonly string[]> =>
      runIdsWhere(world, "first_run_id", heads.runIds);
    const converged = await fleet.settle(chains);
    await fleet.stop();
    const rows = await world.database.pool.query<{
      id: string;
      first_run_id: string;
      chain_index: number;
    }>(
      `select id, first_run_id, chain_index from workflow_runs
       where first_run_id = any($1::uuid[]) order by first_run_id, chain_index, id`,
      [[...heads.runIds]],
    );
    const violations: ChaosViolation[] = [];
    const expectedResults = new Map<string, number>();
    const expectedStatuses = new Map<string, string>();
    heads.runIds.forEach((head, index) => {
      const chain = rows.rows.filter((row) => row.first_run_id === head);
      if (chain.length !== ends(index)) {
        violations.push({
          check: "chain-length",
          runId: head,
          detail: `the chain has ${String(chain.length)} runs, expected ${String(ends(index))}`,
        });
      }
      chain.forEach((row, position) => {
        if (position === chain.length - 1) {
          expectedResults.set(row.id, chainResult(ends(index)));
        } else {
          expectedStatuses.set(row.id, "CONTINUED_AS_NEW");
        }
      });
    });
    const workload: Workload = {
      runIds: rows.rows.map((row) => row.id),
      taskIds: heads.taskIds,
      expectedResults,
      expectedStatuses,
    };
    return outcome(fleet, workload, converged, violations);
  },
};

const UPDATES_PER_RUN = 3;

/**
 * Updates sent through the fault proxy and retried with their update id,
 * some of them twice at once. Every update must complete once.
 */
export const updates: ScenarioBody = {
  name: "updates",
  title: "Updates retried under connection faults",
  injection: `Four runs each wait for ${String(UPDATES_PER_RUN)} updates. Every update is sent through the fault proxy, which breaks the call before some of them, and is retried with the same update id until it lands; one in two is also sent a second time at once. Every update must be accepted once and completed once, and each run must complete with the sum of its updates.`,
  fidelity:
    "The run service and the engines are real; the retries are what a client does after a lost answer. The proxy faults only the connection, not Postgres.",
  async run(world, context) {
    const value = (index: number, update: number): number => (index + 1) * 10 + update;
    const runs = await startEngineRuns(world, context.queueName, 4, {
      workflowType: "tally",
      input: () => ({ count: UPDATES_PER_RUN }),
      expected: (index) =>
        2 *
        Array.from({ length: UPDATES_PER_RUN }, (_, update) => value(index, update + 1)).reduce(
          (total, next) => total + next,
          0,
        ),
    });
    const fleet = await startFaultyFleet(world, context);
    const service: RunService = createRunService(fleet.pool, {
      queueName: context.queueName,
      workflows: createModelRegistry(),
    });
    const accepted = async (runId: string, updateId: string): Promise<boolean> => {
      const found = await world.database.pool.query(
        "select 1 from run_events where run_id = $1 and event_type = 'update_accepted' and payload->>'updateId' = $2",
        [runId, updateId],
      );
      return (found.rowCount ?? 0) > 0;
    };
    const calls = runs.runIds.flatMap((runId, index) =>
      Array.from({ length: UPDATES_PER_RUN }, (_, update) => ({
        runId,
        updateId: `${runId}/add-${String(update + 1)}`,
        argument: value(index, update + 1),
        copies: context.random() < 0.5 ? 2 : 1,
        faulted: context.random() < 0.4,
        waitMs: context.random() < 0.5 ? 0 : 300,
      })),
    );
    const sent = await Promise.all(
      calls.flatMap((call) =>
        Array.from({ length: call.copies }, () =>
          retried(
            (round) => {
              if (call.faulted && round === 0) {
                fleet.injectFault();
              }
              return service.updateRun(world.namespaceId, call.runId, "add", call.argument, {
                updateId: call.updateId,
                waitMs: call.waitMs,
              });
            },
            () => accepted(call.runId, call.updateId),
          ),
        ),
      ),
    );
    const violations: ChaosViolation[] = sent
      .filter((result) => !result.delivered)
      .map(() => ({
        check: "update-sent",
        runId: null,
        detail: `an update did not land in ${String(CALL_ATTEMPTS)} attempts`,
      }));
    const converged = await fleet.settle(() => Promise.resolve(runs.runIds));
    await fleet.stop();
    const duplicates = calls.filter((call) => call.copies > 1).length;
    return outcome(fleet, runs, converged, violations, duplicates);
  },
};

/**
 * External events sent through the fault proxy, before or after their wait
 * started, retried after a lost answer and sometimes sent twice. Every wait
 * receives one event.
 */
export const externalEvents: ScenarioBody = {
  name: "external-events",
  title: "External events under connection faults",
  injection:
    "Six runs each do one step and then wait for the event `paid` with their own key. Each event is sent through the fault proxy at a random moment, before or after its wait starts (it is buffered for a day), retried after a broken call, and one in three is sent twice. Every wait must receive exactly one event and every run must complete with its payload.",
  fidelity:
    "The event service, its buffer and the engines are real. A retried send after a lost answer stores a second event, as it would for a client; the proxy faults only the connection.",
  async run(world, context) {
    const runs = await startEngineRuns(world, context.queueName, 6, {
      workflowType: "invoice",
      input: (index) => ({ value: index + 1, key: invoiceKey(index) }),
      expected: (index) => 7 * (index + 1),
    });
    const fleet = await startFaultyFleet(world, context);
    const service: RunService = createRunService(fleet.pool, { queueName: context.queueName });
    const stored = async (key: string): Promise<boolean> => {
      const found = await world.database.pool.query(
        "select 1 from external_events where namespace_id = $1 and event_name = 'paid' and correlation_key = $2",
        [world.namespaceId, key],
      );
      return (found.rowCount ?? 0) > 0;
    };
    const sends = runs.runIds.map((_, index) => ({
      key: invoiceKey(index),
      payload: 5 * (index + 1),
      delayMs: Math.floor(context.random() * 60),
      copies: context.random() < 1 / 3 ? 2 : 1,
      faulted: context.random() < 0.4,
    }));
    const sent = await Promise.all(
      sends.flatMap((send) =>
        Array.from({ length: send.copies }, async (_, copy) => {
          await pause(send.delayMs + copy * 5);
          return retried(
            (round) => {
              if (send.faulted && round === 0) {
                fleet.injectFault();
              }
              return service.sendEvent(world.namespaceId, {
                eventName: "paid",
                key: send.key,
                payload: send.payload,
                bufferMs: EVENT_BUFFER_MS,
              });
            },
            () => stored(send.key),
          );
        }),
      ),
    );
    const violations: ChaosViolation[] = sent
      .filter((result) => !result.delivered)
      .map(() => ({
        check: "event-sent",
        runId: null,
        detail: `an event was not stored in ${String(CALL_ATTEMPTS)} attempts`,
      }));
    const converged = await fleet.settle(() => Promise.resolve(runs.runIds));
    await fleet.stop();
    const duplicates = sends.filter((send) => send.copies > 1).length;
    return outcome(fleet, runs, converged, violations, duplicates);
  },
};

/**
 * Runs reset at their second step while they run, under connection faults,
 * some of them by two operators at once. No reset run repeats the step
 * before its cut.
 */
export const reset: ScenarioBody = {
  name: "reset",
  title: "Reset while running under connection faults",
  injection:
    "Four runs of three steps run through the fault proxy. Once a run has scheduled its second step (or finished), it is reset to that step; one in three is reset by two callers at once. Each reset run must keep its first step from the cut and run only the second and third, every reset run must complete, and a run a reset replaced while open must end TERMINATED.",
  fidelity:
    "Real resets through the run service race real engines that are still working on the old run. The resets themselves reach Postgres directly; the proxy faults the engines' connections.",
  async run(world, context) {
    const originals = await startEngineRuns(world, context.queueName, 4, {
      workflowType: "pipeline",
      input: (index) => ({ value: index + 1 }),
      expected: (index) => 8 * (index + 1),
    });
    const fleet = await startFaultyFleet(world, context);
    const service: RunService = createRunService(world.database.pool, {
      queueName: context.queueName,
    });
    const violations: ChaosViolation[] = [];
    const copiesOf = originals.runIds.map(() => (context.random() < 1 / 3 ? 2 : 1));
    const resetCopies = async (runId: string, copies: number): Promise<ResetReceipt[]> => {
      await pause(Math.floor(context.random() * 20));
      return Promise.all(
        Array.from({ length: copies }, () =>
          service.resetRun(world.namespaceId, runId, {
            point: { kind: "step", step: 2 },
            reason: "chaos reset",
          }),
        ),
      );
    };
    const waiting = new Set(originals.runIds);
    const started: Promise<ResetReceipt[]>[] = [];
    const nudge = fleet.whenStuck(() => Promise.resolve(originals.runIds));
    await until(async () => {
      const ready = await world.database.pool.query<{ id: string }>(
        `select r.id from workflow_runs r
         where r.id = any($1::uuid[])
           and (r.status <> 'RUNNING'
                or (select count(*) from run_events e
                    where e.run_id = r.id and e.event_type = 'step_scheduled') >= 2)`,
        [[...waiting]],
      );
      for (const row of ready.rows) {
        waiting.delete(row.id);
        started.push(resetCopies(row.id, copiesOf[originals.runIds.indexOf(row.id)] ?? 1));
      }
      if (waiting.size === 0) {
        return true;
      }
      await nudge();
      return false;
    });
    for (const runId of waiting) {
      violations.push({
        check: "reset-point-reached",
        runId,
        detail: "the run never scheduled its second step",
      });
    }
    const receipts = await Promise.all(started);
    const everyRun = async (): Promise<readonly string[]> => [
      ...originals.runIds,
      ...(await runIdsWhere(world, "reset_from_run_id", originals.runIds)),
    ];
    const converged = await fleet.settle(everyRun);
    await fleet.stop();
    const resets = receipts.flat();
    const expectedResults = new Map(originals.expectedResults);
    const expectedStatuses = new Map<string, string>();
    for (const receipt of resets) {
      expectedResults.set(
        receipt.runId,
        originals.expectedResults.get(receipt.resetFromRunId) ?? 0,
      );
      if (receipt.terminatedOriginal) {
        expectedStatuses.set(receipt.resetFromRunId, "TERMINATED");
      }
    }
    const workload: Workload = {
      runIds: [...originals.runIds, ...resets.map((receipt) => receipt.runId)],
      taskIds: originals.taskIds,
      expectedResults,
      expectedStatuses,
    };
    return outcome(fleet, workload, converged, violations, resets.length);
  },
};
