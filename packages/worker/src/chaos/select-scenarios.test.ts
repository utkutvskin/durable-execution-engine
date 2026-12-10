import { describe, expect, it } from "vitest";
import { SCENARIOS, selectScenarios } from "./scenarios.ts";

describe("selectScenarios", () => {
  it("chooses every scenario when no name is given", () => {
    expect(selectScenarios(undefined)).toBe(SCENARIOS);
    expect(selectScenarios(" , ")).toBe(SCENARIOS);
  });

  it("chooses each named scenario on every runtime it runs on, in suite order", () => {
    const chosen = selectScenarios("postgres-restart, worker-kill");
    expect(chosen.map((scenario) => `${scenario.runtime}:${scenario.name}`)).toEqual([
      "recorder:worker-kill",
      "engine:worker-kill",
      "engine:postgres-restart",
    ]);
  });

  it("refuses a name the suite does not know", () => {
    expect(() => selectScenarios("sigkill,sigterm")).toThrow("unknown chaos scenarios: sigterm");
  });
});
