import { describe, expect, it } from "vitest";
import {
  ALL_DEQUEUE_FEATURES,
  buildDequeueStatement,
  type DequeueFeatures,
  type DequeueStatementInput,
} from "./dequeue-statement.ts";

const INPUT: DequeueStatementInput = {
  queueName: "ns/q",
  now: null,
  visibilityTimeoutMs: 1_000,
  limit: 5,
  workerId: "worker-a",
  workerVersion: null,
  stickyFor: "worker-a",
  poisonThreshold: 3,
  taskTypes: ["WORKFLOW_TASK", "STEP_TASK"],
};

const NONE: DequeueFeatures = {
  priorities: false,
  concurrencyKeys: false,
  stickiness: false,
  pauses: false,
};

function highestPlaceholder(text: string): number {
  return Math.max(0, ...[...text.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])));
}

describe("the dequeue statement builder", () => {
  it("names no table of a gated feature when every feature is off", () => {
    const { text } = buildDequeueStatement(INPUT, undefined, NONE);

    expect(text).not.toContain("concurrency_slots");
    expect(text).not.toContain("run_stickiness");
    expect(text).not.toContain("worker_heartbeats");
    expect(text).not.toContain("priority desc, lane_rank");
    expect(text).toContain("concurrency_key is null and step_concurrency_key is null");
  });

  it("binds exactly the values its placeholders name for every combination of features", () => {
    const names = Object.keys(ALL_DEQUEUE_FEATURES) as (keyof DequeueFeatures)[];
    for (let mask = 0; mask < 2 ** names.length; mask += 1) {
      const features = Object.fromEntries(
        names.map((name, index) => [name, (mask & (1 << index)) !== 0]),
      ) as unknown as DequeueFeatures;
      const held = { namespaceIds: ["00000000-0000-0000-0000-000000000001"], runIds: [] };

      const statement = buildDequeueStatement(INPUT, held, features);

      expect(highestPlaceholder(statement.text)).toBe(statement.values.length);
    }
  });

  it("binds the sticky worker only while stickiness is served", () => {
    const off = buildDequeueStatement(INPUT, undefined, {
      ...ALL_DEQUEUE_FEATURES,
      stickiness: false,
    });
    const on = buildDequeueStatement(INPUT, undefined, ALL_DEQUEUE_FEATURES);

    expect(on.values.length - off.values.length).toBe(1);
    expect(on.text).toContain("run_stickiness");
    expect(off.text).not.toContain("run_stickiness");
  });

  it("builds the statement of every feature on by default", () => {
    expect(buildDequeueStatement(INPUT)).toEqual(
      buildDequeueStatement(INPUT, undefined, ALL_DEQUEUE_FEATURES),
    );
  });
});
