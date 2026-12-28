import type { ToolRequest } from "./model.ts";

/**
 * The system the tools act on. `run` gets the id of the call as an
 * idempotency key: a call that is repeated after a crash has one effect.
 */
export interface Toolbox {
  run(callId: string, request: ToolRequest): Promise<string>;
}

/**
 * A shop in memory, with what the tools did to it.
 */
export interface InMemoryShop extends Toolbox {
  /** The refunded amount in cents by call id. */
  refunds(): ReadonlyMap<string, number>;
}

/**
 * Creates a shop whose `orders` map an order id to its price in cents.
 */
export function createInMemoryShop(orders: Readonly<Record<string, number>>): InMemoryShop {
  const refunded = new Map<string, number>();

  function answer(callId: string, { tool, input }: ToolRequest): string {
    const price = orders[input.orderId];
    if (price === undefined) {
      return `${input.orderId} does not exist`;
    }
    if (tool === "lookup_order") {
      return `${input.orderId} cost ${String(price)} cents`;
    }
    if (tool === "issue_refund") {
      const amount = input.amountCents ?? price;
      refunded.set(callId, amount);
      return `refunded ${String(amount)} cents of ${input.orderId}`;
    }
    return `there is no tool named ${tool}`;
  }

  return {
    run: (callId, request) => Promise.resolve(answer(callId, request)),
    refunds: () => refunded,
  };
}
