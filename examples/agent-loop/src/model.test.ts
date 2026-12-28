import { describe, expect, it } from "vitest";
import { createScriptedModel, type Message } from "./model.ts";

const model = createScriptedModel();
const ask: Message = { role: "user", text: "please refund order-1" };
const lookup: Message = {
  role: "tool",
  callId: "c:1",
  request: { tool: "lookup_order", input: { orderId: "order-1" } },
  outcome: "done",
  output: "order-1 cost 5000 cents",
};
const refused: Message = {
  role: "tool",
  callId: "c:2",
  request: { tool: "issue_refund", input: { orderId: "order-1", amountCents: 5_000 } },
  outcome: "refused",
  output: "too much",
};

describe("the scripted model", () => {
  it("asks which order is meant when the request names none", async () => {
    expect(await model.next([{ role: "user", text: "refund me" }])).toEqual({
      type: "answer",
      text: "Which order is this about?",
    });
  });

  it("looks the order up, then asks for a refund of its price", async () => {
    expect(await model.next([ask])).toMatchObject({ request: { tool: "lookup_order" } });
    expect(await model.next([ask, lookup])).toMatchObject({
      request: { tool: "issue_refund", input: { orderId: "order-1", amountCents: 5_000 } },
    });
  });

  it("accepts a refusal unless a later instruction changes the amount", async () => {
    expect(await model.next([ask, lookup, refused])).toMatchObject({ type: "answer" });
    const steered: Message = { role: "user", text: "refund half of it" };
    expect(await model.next([ask, lookup, steered, refused])).toMatchObject({
      request: { tool: "issue_refund", input: { amountCents: 2_500 } },
    });
  });
});
