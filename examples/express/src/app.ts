import { signalWorkflow, startWorkflow, withTransaction, type Pool } from "@dee/core";
import express, { type Express } from "express";
import { fulfilOrder, paid, type FulfilOrderInput, type Payment } from "./workflow.ts";

/**
 * What the routes need: the application's pool and the schema the engine
 * tables were migrated into.
 */
export interface AppOptions {
  readonly pool: Pool;
  readonly engineSchema: string;
}

interface OrderRow {
  readonly id: string;
  readonly customer: string;
  readonly status: string;
  readonly run_id: string;
}

function textField(body: unknown, field: string): string | undefined {
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  const value = (body as Record<string, unknown>)[field];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * Creates the application's own table in the schema `pool` points at.
 */
export async function createShopTables(pool: Pool): Promise<void> {
  await pool.query(`
    create table if not exists shop_orders (
      id text primary key,
      customer text not null,
      status text not null default 'placed' check (status in ('placed', 'paid', 'shipped')),
      run_id uuid
    )
  `);
}

/**
 * Inserts an order and starts its workflow in one transaction. Returns the
 * run id, or `undefined` when the order exists already.
 */
export async function placeOrder(
  { pool, engineSchema }: AppOptions,
  order: { readonly id: string; readonly customer: string },
): Promise<string | undefined> {
  return withTransaction(pool, async (client) => {
    const inserted = await client.query(
      "insert into shop_orders (id, customer) values ($1, $2) on conflict (id) do nothing",
      [order.id, order.customer],
    );
    if (inserted.rowCount === 0) {
      return undefined;
    }
    const { runId } = await startWorkflow(client, {
      workflowType: fulfilOrder.workflowType,
      input: { orderId: order.id } satisfies FulfilOrderInput,
      schema: engineSchema,
    });
    await client.query("update shop_orders set run_id = $2 where id = $1", [order.id, runId]);
    return runId;
  });
}

/**
 * Marks a placed order as paid and signals its run in one transaction.
 * Returns false when there is no such order or it was paid before, so a
 * payment webhook that is delivered twice signals once.
 */
export async function recordPayment(
  { pool, engineSchema }: AppOptions,
  orderId: string,
  payment: Payment,
): Promise<boolean> {
  return withTransaction(pool, async (client) => {
    const updated = await client.query<Pick<OrderRow, "run_id">>(
      "update shop_orders set status = 'paid' where id = $1 and status = 'placed' returning run_id",
      [orderId],
    );
    const order = updated.rows[0];
    if (order === undefined) {
      return false;
    }
    await signalWorkflow(client, {
      runId: order.run_id,
      signalName: paid.signalName,
      payload: payment,
      schema: engineSchema,
    });
    return true;
  });
}

/**
 * The Express app: `POST /orders`, `POST /orders/:id/payment` and
 * `GET /orders/:id`. The two writes go through `placeOrder` and
 * `recordPayment`; no route calls the engine's HTTP API.
 */
export function createApp(options: AppOptions): Express {
  const app = express();
  app.use(express.json());

  app.post("/orders", async (request, response) => {
    const id = textField(request.body, "id");
    const customer = textField(request.body, "customer");
    if (id === undefined || customer === undefined) {
      response.status(400).json({ error: "an order needs an id and a customer" });
      return;
    }
    const runId = await placeOrder(options, { id, customer });
    if (runId === undefined) {
      response.status(409).json({ error: `order ${id} exists already` });
      return;
    }
    response.status(202).json({ id, runId });
  });

  app.post("/orders/:id/payment", async (request, response) => {
    const paymentId = textField(request.body, "paymentId");
    if (paymentId === undefined) {
      response.status(400).json({ error: "a payment needs a paymentId" });
      return;
    }
    if (!(await recordPayment(options, request.params.id, { paymentId }))) {
      response
        .status(409)
        .json({ error: `order ${request.params.id} does not wait for a payment` });
      return;
    }
    response.status(202).json({ id: request.params.id });
  });

  app.get("/orders/:id", async (request, response) => {
    const found = await options.pool.query<OrderRow>(
      "select id, customer, status, run_id from shop_orders where id = $1",
      [request.params.id],
    );
    const order = found.rows[0];
    if (order === undefined) {
      response.status(404).json({ error: `order ${request.params.id} does not exist` });
      return;
    }
    response.json({
      id: order.id,
      customer: order.customer,
      status: order.status,
      runId: order.run_id,
    });
  });

  return app;
}
