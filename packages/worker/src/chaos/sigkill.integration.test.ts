import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCENARIOS, runRepetition, type ChaosScenario } from "./scenarios.ts";
import { createChaosWorld, type ChaosWorld } from "./world.ts";

const MAX_REPETITIONS = 10;

function sigkillScenario(): ChaosScenario {
  const scenario = SCENARIOS.find((candidate) => candidate.name === "sigkill");
  if (scenario === undefined) {
    throw new Error("the chaos suite has no sigkill scenario");
  }
  return scenario;
}

describe("the sigkill chaos scenario", () => {
  let world: ChaosWorld;

  beforeAll(async () => {
    world = await createChaosWorld();
  });

  afterAll(async () => {
    await world.database.close();
  });

  it("catches an ack that skips its lease check as a lost step task", async () => {
    const scenario = sigkillScenario();
    const checks: string[] = [];
    let repetitions = 0;
    while (repetitions < MAX_REPETITIONS && !checks.includes("task-not-lost")) {
      const result = await runRepetition(scenario, world, repetitions, {
        plantedBug: "ack-skips-lease-check",
      });
      checks.push(...result.violations.map((violation) => violation.check));
      repetitions += 1;
    }
    expect(checks).toContain("task-not-lost");
    expect(checks).toContain("run-terminal-or-advancing");
    expect(checks).not.toContain("scenario-error");
  }, 1_200_000);
});
