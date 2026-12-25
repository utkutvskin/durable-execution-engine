import { afterEach, describe, expect, it } from "vitest";
import { createClient } from "@dee/client";
import { createShiftableClock } from "../../../packages/worker/src/chaos/world.ts";
import {
  startTestEnvironment,
  type TestEnvironment,
} from "../../../packages/cli/src/test-support.ts";
import { hello, steps, workflows } from "./index.ts";

describe("hello", () => {
  let current: TestEnvironment | undefined;

  afterEach(async () => {
    await current?.close();
    current = undefined;
  });

  it("exports one workflow and one step", () => {
    expect(workflows.map((workflow) => workflow.workflowType)).toEqual(["hello"]);
    expect(steps.map((step) => step.stepType)).toEqual(["hello.build-greeting"]);
  });

  it("stays suspended on its timer until the clock passes one second", async () => {
    const clock = createShiftableClock();
    current = await startTestEnvironment({ workflows, steps }, { clock });
    const { apiKey, client: explorer, url } = current.environment;
    const run = await createClient({ baseUrl: url, apiKey }).start(hello, { name: "ada" });
    await expect
      .poll(async () =>
        (await explorer.history(run.runId)).some((item) => item.event.type === "timer_started"),
      )
      .toBe(true);
    expect((await run.describe()).status).toBe("RUNNING");
    clock.shift(1_001);
    expect(await run.result()).toEqual({ greeting: "hello, ada" });
  });

  it("returns the first run for a repeated idempotency key", async () => {
    const clock = createShiftableClock();
    current = await startTestEnvironment({ workflows, steps }, { clock });
    const { apiKey, client: explorer, url } = current.environment;
    const client = createClient({ baseUrl: url, apiKey });
    const first = await client.start(hello, { name: "grace" }, { idempotencyKey: "k-1" });
    const second = await client.start(hello, { name: "grace" }, { idempotencyKey: "k-1" });
    expect(second.runId).toBe(first.runId);
    expect((await explorer.listRuns({ workflowType: "hello" })).runs).toHaveLength(1);
  });
});
