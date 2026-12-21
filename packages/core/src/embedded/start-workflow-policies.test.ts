import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGzipPayloadCodec } from "../codec/payload-codec.ts";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { withTransaction } from "../db/transaction.ts";
import { SingletonRunOpenError, createPendingStartFirer } from "../run/start-policies.ts";
import {
  startWorkflow,
  type StartWorkflowInput,
  type StartWorkflowResult,
} from "./transactional.ts";

function movableClock(): { now(): Date; advance(ms: number): void } {
  let elapsed = 0;
  const start = new Date("2026-05-01T09:00:00.000Z").getTime();
  return {
    now: () => new Date(start + elapsed),
    advance(ms: number): void {
      elapsed += ms;
    },
  };
}

describe("startWorkflow with start policies", () => {
  let database: IsolatedSchema;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
  });

  afterAll(async () => {
    await database.close();
  });

  function start(input: StartWorkflowInput): Promise<StartWorkflowResult> {
    return withTransaction(database.pool, (client) => startWorkflow(client, input));
  }

  it("records a debounced start in the caller's transaction and fires it with the last input", async () => {
    const clock = movableClock();
    const debounce = { key: "inbox-1", windowMs: 1000 };
    const first = await start({ workflowType: "digest", input: { n: 1 }, debounce, clock });
    clock.advance(200);
    const second = await start({ workflowType: "digest", input: { n: 2 }, debounce, clock });
    expect(first).toMatchObject({ created: false, pending: { kind: "debounce", startCount: 1 } });
    expect(second).toMatchObject({ runId: first.runId, pending: { startCount: 2 } });
    clock.advance(1000);
    const fired = await createPendingStartFirer(database.pool, { clock }).fireDue();
    expect(fired.debounced).toEqual([first.runId]);
    const run = await database.pool.query<{ input: unknown }>(
      "select input from workflow_runs where id = $1",
      [first.runId],
    );
    expect(run.rows).toEqual([{ input: { n: 2 } }]);
  });

  it("refuses a second singleton start and queues one that asks to wait", async () => {
    const singleton = { key: "rebuild" };
    const first = await start({ workflowType: "rebuild", singleton });
    expect(first.created).toBe(true);
    await expect(start({ workflowType: "rebuild", singleton })).rejects.toBeInstanceOf(
      SingletonRunOpenError,
    );
    const queued = await start({
      workflowType: "rebuild",
      singleton: { key: "rebuild", whenOpen: "queue" },
    });
    expect(queued).toMatchObject({ created: false, pending: { kind: "singleton", fireAt: null } });
  });

  it("gives an idempotency key a TTL on the given clock and encodes the input with the payload codec", async () => {
    const clock = movableClock();
    const payloadCodec = createGzipPayloadCodec();
    const input: StartWorkflowInput = {
      workflowType: "charge",
      input: { amount: 5 },
      idempotencyKey: "charge-1",
      idempotencyTtlMs: 10_000,
      payloadCodec,
      clock,
    };
    const first = await start(input);
    clock.advance(9_999);
    const repeated = await start(input);
    clock.advance(1);
    const renewed = await start(input);
    expect(repeated).toEqual({ runId: first.runId, created: false });
    expect(renewed.created).toBe(true);
    expect(renewed.runId).not.toBe(first.runId);
    const stored = await database.pool.query<{ input: unknown }>(
      "select input from workflow_runs where id = $1",
      [renewed.runId],
    );
    expect(stored.rows[0]?.input).toEqual(payloadCodec.encode({ amount: 5 }));
  });
});
