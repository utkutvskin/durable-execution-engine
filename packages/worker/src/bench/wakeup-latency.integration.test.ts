import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, type Pool } from "@dee/core";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { measureStartLatency } from "./wakeup-latency.ts";

const POLL_INTERVAL_MS = 500;
const HALF_A_POLL_WAIT_MS = POLL_INTERVAL_MS / 2;

describe("idle-queue start latency", () => {
  let database: IsolatedSchema;
  let notifying: Pool;
  let namespaceId: string;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    notifying = createPool(process.env, { schema: database.schema, notifyWakeups: true });
    const namespace = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    namespaceId = namespace.rows[0]?.id ?? "";
  });

  afterAll(async () => {
    await notifying.end();
    await database.close();
  });

  it("reaches the first step within half a poll wait at the median with wake-ups on an idle engine", async () => {
    const summary = await measureStartLatency({
      enginePool: notifying,
      producerPool: notifying,
      namespaceId,
      queueName: "latency-notify",
      wakeups: true,
      samples: 20,
      pollIntervalMs: POLL_INTERVAL_MS,
    });

    expect(summary.count).toBe(20);
    expect(summary.p50Ms).toBeLessThan(HALF_A_POLL_WAIT_MS);
  });

  it("waits more than half a poll wait at the median without wake-ups, which is what they remove", async () => {
    const summary = await measureStartLatency({
      enginePool: database.pool,
      producerPool: database.pool,
      namespaceId,
      queueName: "latency-poll",
      wakeups: false,
      samples: 8,
      pollIntervalMs: POLL_INTERVAL_MS,
    });

    expect(summary.p50Ms).toBeGreaterThan(HALF_A_POLL_WAIT_MS);
  });
});
