import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { jsonCodec } from "../event-store/codec.ts";
import type { WorkflowEvent } from "../event-store/events.ts";
import { createPostgresEventStore, type EventStore } from "../event-store/event-store.ts";
import { awaitUpdateOutcome, type UpdateOutcome } from "./update-service.ts";

const RECEIPT = { updateId: "last", sequenceNumber: 2 };
const WAIT_MS = 1_000;

type Method = (...args: unknown[]) => unknown;

function intercepting<T extends object>(
  target: T,
  name: string,
  replace: (call: Method) => Method,
) {
  return new Proxy(target, {
    get(object, property): unknown {
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value !== "function") {
        return value;
      }
      const bound = (value as Method).bind(object);
      return property === name ? replace(bound) : bound;
    },
  });
}

function beforeStatement(pool: Pool, position: number, write: () => Promise<void>): Pool {
  let sent = 0;
  return intercepting(
    pool,
    "connect",
    (connect) => async () =>
      intercepting((await connect()) as object, "query", (query) => async (...args) => {
        sent += 1;
        if (sent === position) {
          await write();
        }
        return query(...args);
      }),
  );
}

describe("waiting for an update while its run closes", () => {
  let database: IsolatedSchema;
  let store: EventStore;
  let runId: string;
  let polls: number;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    store = createPostgresEventStore(database.pool);
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    polls = 0;
    const namespace = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values (gen_random_uuid()::text) returning id",
    );
    const run = await database.pool.query<{ id: string }>(
      "insert into workflow_runs (namespace_id, workflow_type) values ($1, 'tally') returning id",
      [namespace.rows[0]?.id],
    );
    runId = run.rows[0]?.id ?? "";
    await store.append(runId, 0, [
      { type: "run_started", workflowType: "tally", input: {} },
      { type: "update_accepted", updateId: RECEIPT.updateId, updateName: "add", argument: 3 },
    ]);
  });

  async function closeWith(events: readonly WorkflowEvent[]): Promise<void> {
    await store.append(runId, RECEIPT.sequenceNumber, events);
    await database.pool.query("update workflow_runs set status = 'COMPLETED' where id = $1", [
      runId,
    ]);
  }

  async function outcomeWhenClosedBefore(
    position: number,
    events: readonly WorkflowEvent[],
  ): Promise<UpdateOutcome> {
    let now = 0;
    return awaitUpdateOutcome(
      beforeStatement(database.pool, position, () => closeWith(events)),
      jsonCodec,
      runId,
      RECEIPT,
      WAIT_MS,
      {
        nowMs: () => now,
        sleep: (ms) => {
          polls += 1;
          now += ms;
          return Promise.resolve();
        },
      },
    );
  }

  const closed: WorkflowEvent = { type: "run_completed", result: null };

  it.each([1, 2, 3, 4])(
    "returns the result when the update completes and closes the run before statement %i of the wait",
    async (position) => {
      const outcome = await outcomeWhenClosedBefore(position, [
        { type: "update_completed", updateId: RECEIPT.updateId, result: 3 },
        closed,
      ]);

      expect(outcome).toEqual({ status: "completed", ...RECEIPT, result: 3 });
      expect(polls).toBeLessThanOrEqual(2);
    },
  );

  it("returns the handler's error when the failed update closes the run between the two reads", async () => {
    const error = { name: "Error", message: "the tally is closed" };

    const outcome = await outcomeWhenClosedBefore(2, [
      { type: "update_completed", updateId: RECEIPT.updateId, result: null, error },
      closed,
    ]);

    expect(outcome).toEqual({ status: "failed", ...RECEIPT, error });
  });

  it("stops waiting with accepted when the run closes without completing the update", async () => {
    const outcome = await outcomeWhenClosedBefore(2, [closed]);

    expect(outcome).toEqual({ status: "accepted", ...RECEIPT });
    expect(polls).toBeLessThanOrEqual(1);
  });
});
