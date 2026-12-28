import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createIsolatedSchema,
  type IsolatedSchema,
} from "../../../packages/core/src/db/test-harness.ts";
import { startShop, type Shop } from "./server.ts";

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

describe("express", () => {
  let database: IsolatedSchema;
  let engineSchema: string;
  let shop: Shop;
  let errors: unknown[];

  beforeEach(async () => {
    database = await createIsolatedSchema();
    engineSchema = `${database.schema}_dee`;
    errors = [];
    shop = await startShop({
      pool: database.pool,
      engineSchema,
      port: 0,
      pollIntervalMs: 5,
      onError: (error) => errors.push(error),
    });
  });

  afterEach(async () => {
    await shop.stop();
    await database.pool.query(`drop schema if exists "${engineSchema}" cascade`);
    await database.close();
  });

  async function send(method: "GET" | "POST", path: string, body?: unknown): Promise<Answer> {
    const response = await fetch(`${shop.url}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return {
      status: response.status,
      body: (await response.json().catch(() => ({}))) as Record<string, unknown>,
    };
  }

  async function count(table: string): Promise<number> {
    const result = await database.pool.query<{ count: number }>(
      `select count(*)::int as count from ${table}`,
    );
    return result.rows[0]?.count ?? -1;
  }

  it("starts the workflow with the order and ships it once it is paid", async () => {
    const placed = await send("POST", "/orders", { id: "o-1", customer: "ada" });
    expect(placed.status).toBe(202);
    expect((await send("GET", "/orders/o-1")).body).toEqual({
      id: "o-1",
      customer: "ada",
      status: "placed",
      runId: placed.body["runId"],
    });

    expect((await send("POST", "/orders/o-1/payment", { paymentId: "p-1" })).status).toBe(202);

    await expect
      .poll(async () => (await send("GET", "/orders/o-1")).body["status"], { timeout: 15_000 })
      .toBe("shipped");
    await expect
      .poll(
        async () =>
          (
            await database.pool.query<{ result: unknown }>(
              `select result from "${engineSchema}".workflow_runs where status = 'COMPLETED'`,
            )
          ).rows,
        { timeout: 15_000 },
      )
      .toEqual([{ result: { orderId: "o-1", paymentId: "p-1", trackingId: "track-o-1" } }]);
    expect(errors).toEqual([]);
  });

  it("leaves neither an order nor a run when the transaction fails after the start", async () => {
    await database.pool.query(
      "alter table shop_orders add constraint no_run check (run_id is null)",
    );

    expect((await send("POST", "/orders", { id: "o-2", customer: "grace" })).status).toBe(500);

    expect(await count("shop_orders")).toBe(0);
    expect(await count(`"${engineSchema}".workflow_runs`)).toBe(0);
    expect(await count(`"${engineSchema}".tasks`)).toBe(0);
  });

  it("starts one run for an order that is posted twice at the same time", async () => {
    const order = { id: "o-3", customer: "alan" };
    const answers = await Promise.all([1, 2].map(() => send("POST", "/orders", order)));
    expect(answers.map((answer) => answer.status).sort()).toEqual([202, 409]);
    expect(await count(`"${engineSchema}".workflow_runs`)).toBe(1);
  });

  it("signals the run once when a payment is delivered twice", async () => {
    await send("POST", "/orders", { id: "o-4", customer: "barbara" });
    const payment = { paymentId: "p-4" };
    const answers = await Promise.all(
      [1, 2].map(() => send("POST", "/orders/o-4/payment", payment)),
    );
    expect(answers.map((answer) => answer.status).sort()).toEqual([202, 409]);
    const signals = await database.pool.query(
      `select 1 from "${engineSchema}".run_events where event_type = 'signal_received'`,
    );
    expect(signals.rowCount).toBe(1);
  });

  it("refuses a request without the fields it needs and an unknown order", async () => {
    expect((await send("POST", "/orders", { id: "o-5" })).status).toBe(400);
    expect((await send("POST", "/orders/o-5/payment", {})).status).toBe(400);
    expect((await send("POST", "/orders/o-5/payment", { paymentId: "p" })).status).toBe(409);
    expect((await send("GET", "/orders/o-5")).status).toBe(404);
  });
});
