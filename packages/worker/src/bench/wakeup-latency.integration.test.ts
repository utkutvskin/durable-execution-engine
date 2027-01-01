import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, type Pool } from "@dee/core";
import { createIsolatedDatabase, type IsolatedSchema } from "../../../core/src/db/test-harness.ts";
import { measureStartLatency } from "./wakeup-latency.ts";

const POLL_INTERVAL_MS = 500;
const HALF_A_POLL_WAIT_MS = POLL_INTERVAL_MS / 2;

interface IdlePool {
  readonly pool: Pool;
  /**
   * Resolves as the second empty poll for workflow tasks that began after the
   * call ends. The decision pool is then waiting out its poll interval: the
   * poll that the end of the previous run triggers is one of the two.
   */
  backedOff(): Promise<void>;
}

function watchDecisionPolls(pool: Pool): IdlePool {
  let emptyPolls = 0;
  let waiter: { readonly after: number; readonly resolve: () => void } | undefined;
  const watched = new Proxy(pool, {
    get(target, property, receiver) {
      if (property !== "query") {
        return Reflect.get(target, property, receiver) as unknown;
      }
      return async (text: string, values: unknown[]) => {
        const waiterAtStart = waiter;
        const result = await target.query(text, values);
        const isDecisionPoll =
          text.includes("for update skip locked") &&
          values.some((value) => Array.isArray(value) && value.includes("WORKFLOW_TASK"));
        if (isDecisionPoll && result.rowCount === 0 && waiterAtStart !== undefined) {
          emptyPolls += 1;
          if (waiter === waiterAtStart && emptyPolls >= waiterAtStart.after) {
            waiter = undefined;
            waiterAtStart.resolve();
          }
        }
        return result;
      };
    },
  });
  return {
    pool: watched,
    backedOff: () =>
      new Promise<void>((resolve) => {
        waiter = { after: emptyPolls + 2, resolve };
      }),
  };
}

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
    const idle = watchDecisionPolls(database.pool);
    const summary = await measureStartLatency({
      enginePool: idle.pool,
      producerPool: database.pool,
      namespaceId,
      queueName: "latency-poll",
      wakeups: false,
      samples: 4,
      pollIntervalMs: POLL_INTERVAL_MS,
      idle: () => idle.backedOff(),
    });

    expect(summary.minMs).toBeGreaterThan(HALF_A_POLL_WAIT_MS);
    expect(summary.p50Ms).toBeGreaterThan(HALF_A_POLL_WAIT_MS);
  });
});
