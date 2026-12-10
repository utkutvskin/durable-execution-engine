import { writeFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderChaosReport } from "./report.ts";
import { closeRestartableWorld } from "./restartable-world.ts";
import { runRepetition, selectScenarios, type RepetitionResult } from "./scenarios.ts";
import { createChaosWorld, type ChaosWorld } from "./world.ts";

const REPETITIONS = Number(process.env["DEE_CHAOS_REPETITIONS"] ?? 10);
const CHOSEN = selectScenarios(process.env["DEE_CHAOS_SCENARIOS"]);
const SCENARIO_TIMEOUT_MS = Math.max(900_000, REPETITIONS * 120_000);

describe("chaos suite", () => {
  const results: RepetitionResult[] = [];
  let world: ChaosWorld;

  beforeAll(async () => {
    world = await createChaosWorld();
  });

  afterAll(async () => {
    const reportPath = process.env["DEE_CHAOS_REPORT"];
    if (reportPath !== undefined && reportPath !== "") {
      await writeFile(reportPath, renderChaosReport(CHOSEN, results));
    }
    await world.database.close();
    await closeRestartableWorld();
  });

  it.each(CHOSEN.map((scenario) => [scenario.name, scenario.runtime, scenario] as const))(
    "%s on the %s runtime: every repetition breaks no invariant",
    async (_name, _runtime, scenario) => {
      const own: RepetitionResult[] = [];
      for (let repetition = 0; repetition < REPETITIONS; repetition += 1) {
        own.push(await runRepetition(scenario, world, repetition));
      }
      results.push(...own);
      const violations = own.flatMap((result) =>
        result.violations.map(
          (violation) =>
            `${scenario.runtime}:${scenario.name}#${String(result.repetition)} seed ${String(result.seed)} ${violation.check}: ${violation.detail}`,
        ),
      );
      expect(violations).toEqual([]);
      expect(own).toHaveLength(REPETITIONS);
      expect(own.every((result) => result.faults > 0)).toBe(true);
    },
    SCENARIO_TIMEOUT_MS,
  );
});
