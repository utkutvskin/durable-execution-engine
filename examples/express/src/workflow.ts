import {
  defineSignal,
  defineStep,
  defineWorkflow,
  type Pool,
  type StepDefinition,
} from "@dee/core";

/**
 * The input of the `shop.fulfil-order` workflow.
 */
export interface FulfilOrderInput {
  readonly orderId: string;
}

/**
 * The payload of the `paid` signal.
 */
export interface Payment {
  readonly paymentId: string;
}

/**
 * The result of the `shop.fulfil-order` workflow.
 */
export interface FulfilOrderResult {
  readonly orderId: string;
  readonly paymentId: string;
  readonly trackingId: string;
}

/**
 * Tells the run of an order that its payment arrived.
 */
export const paid = defineSignal<Payment>("paid");

/**
 * Ships an order and returns the tracking id.
 */
export const shipOrder = defineStep<FulfilOrderInput, string>("shop.ship-order");

/**
 * Waits for the payment of an order, then ships it.
 */
export const fulfilOrder = defineWorkflow(
  "shop.fulfil-order",
  async (ctx, input: FulfilOrderInput): Promise<FulfilOrderResult> => {
    const { paymentId } = await ctx.waitForSignal(paid);
    const trackingId = await ctx.step(shipOrder, input);
    return { orderId: input.orderId, paymentId, trackingId };
  },
);

/**
 * Gives the steps their handlers over the application's own tables, which
 * `pool` points at. Shipping sets the state of the order, so running it twice
 * ships once.
 */
export function createShopSteps(pool: Pool): readonly StepDefinition<never>[] {
  const ship = defineStep(shipOrder, {
    handler: async ({ orderId }) => {
      await pool.query("update shop_orders set status = 'shipped' where id = $1", [orderId]);
      return `track-${orderId}`;
    },
  });
  return [ship];
}
