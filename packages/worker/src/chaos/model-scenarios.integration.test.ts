import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FAMILY_SIZE } from "./model-flow.ts";
import { childWorkflows, continueAsNew, externalEvents, updates } from "./model-scenarios.ts";
import type { RepetitionContext, ScenarioBody, ScenarioOutcome } from "./scenarios.ts";
import { createSeededRandom } from "./seeded-random.ts";
import { createChaosWorld, verifyWorkload, type ChaosWorld } from "./world.ts";

describe("the chaos workloads over the whole model", () => {
  let world: ChaosWorld;
  let queues = 0;

  beforeAll(async () => {
    world = await createChaosWorld();
  });

  afterAll(async () => {
    await world.database.close();
  });

  function contextFor(scenario: ScenarioBody, seed: number): RepetitionContext {
    queues += 1;
    return {
      repetition: 0,
      seed,
      random: createSeededRandom(seed),
      queueName: `model/${scenario.name}-${String(queues)}`,
      runtime: "engine",
    };
  }

  async function runOnce(scenario: ScenarioBody, seed: number): Promise<ScenarioOutcome> {
    const outcome = await scenario.run(world, contextFor(scenario, seed));
    expect(outcome.converged).toBe(true);
    expect(outcome.violations ?? []).toEqual([]);
    expect(outcome.faults).toBeGreaterThan(0);
    return outcome;
  }

  async function count(sql: string, values: readonly unknown[]): Promise<number> {
    const result = await world.database.pool.query<{ count: string }>(sql, [...values]);
    return Number(result.rows[0]?.count);
  }

  it("checks every child the parents started, each child's result reaching its parent once", async () => {
    const outcome = await runOnce(childWorkflows, 1);
    const parents = outcome.workload.taskIds.length;
    expect(outcome.workload.runIds).toHaveLength(parents * (1 + FAMILY_SIZE));
    const delivered = await count(
      `select count(*) from run_events
       where run_id = any($1::uuid[]) and event_type in ('child_completed', 'child_failed')`,
      [outcome.workload.runIds],
    );
    expect(delivered).toBe(parents * FAMILY_SIZE);
    expect((await verifyWorkload(world, outcome.workload, true)).violations).toEqual([]);
  });

  it("expects every run of a chain but the last to continue as new", async () => {
    const outcome = await runOnce(continueAsNew, 2);
    const continued = [...(outcome.workload.expectedStatuses ?? new Map()).values()];
    expect(continued.length).toBeGreaterThan(0);
    expect(new Set(continued)).toEqual(new Set(["CONTINUED_AS_NEW"]));
    expect(outcome.workload.runIds).toHaveLength(
      continued.length + outcome.workload.expectedResults.size,
    );
    expect(outcome.workload.expectedResults.size).toBe(6);
  });

  it("accepts every update once although some were sent twice and retried", async () => {
    const outcome = await runOnce(updates, 3);
    const accepted = await world.database.pool.query<{ run_id: string; updates: string }>(
      `select run_id, count(*) as updates from run_events
       where run_id = any($1::uuid[]) and event_type = 'update_accepted'
       group by run_id order by run_id`,
      [outcome.workload.runIds],
    );
    expect(accepted.rows.map((row) => Number(row.updates))).toEqual([3, 3, 3, 3]);
    expect(
      await count(
        `select count(*) from run_events
         where run_id = any($1::uuid[]) and event_type = 'update_completed'`,
        [outcome.workload.runIds],
      ),
    ).toBe(12);
  });

  it("delivers one event to each wait although some events were sent twice", async () => {
    const outcome = await runOnce(externalEvents, 4);
    const received = await count(
      `select count(*) from run_events
       where run_id = any($1::uuid[]) and event_type = 'event_received'`,
      [outcome.workload.runIds],
    );
    const stored = await count("select count(*) from external_events where namespace_id = $1", [
      world.namespaceId,
    ]);
    expect(received).toBe(6);
    expect(stored).toBeGreaterThan(6);
  });
});
