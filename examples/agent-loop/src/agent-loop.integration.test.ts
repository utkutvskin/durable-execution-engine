import { createClient, type RunHandle } from "@dee/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  startTestEnvironment,
  type TestEnvironment,
} from "../../../packages/cli/src/test-support.ts";
import { createScriptedModel, type Model } from "./model.ts";
import { createInMemoryShop, type InMemoryShop } from "./shop.ts";
import { createAgentSteps } from "./steps.ts";
import {
  agentLoop,
  decision,
  instruct,
  progress,
  type AgentInput,
  type AgentResult,
  type PendingCall,
} from "./workflow.ts";

describe("agent loop", () => {
  let current: TestEnvironment | undefined;
  let shop: InMemoryShop;
  let modelCalls: number;

  afterEach(async () => {
    await current?.close();
    current = undefined;
  });

  async function start(
    overrides: Partial<AgentInput> = {},
    model: Model = createScriptedModel(),
  ): Promise<RunHandle<AgentResult>> {
    shop = createInMemoryShop({ "order-1": 5_000 });
    modelCalls = 0;
    const counted: Model = {
      next: (conversation, signal) => {
        modelCalls += 1;
        return model.next(conversation, signal);
      },
    };
    current = await startTestEnvironment({
      workflows: [agentLoop],
      steps: createAgentSteps(counted, shop),
    });
    const { url, apiKey } = current.environment;
    return createClient({ baseUrl: url, apiKey }).start(agentLoop, {
      conversationId: "c-1",
      request: "please refund order-1",
      ...overrides,
    });
  }

  async function pendingCall(run: RunHandle<AgentResult>, callId: string): Promise<PendingCall> {
    await expect
      .poll(async () => (await run.query(progress)).pending?.callId, { timeout: 15_000 })
      .toBe(callId);
    const { pending } = await run.query(progress);
    if (pending === null) {
      throw new Error(`${callId} is no longer pending`);
    }
    return pending;
  }

  it("runs a harmless tool at once and a refund only after a person approved it", async () => {
    const run = await start();
    const call = await pendingCall(run, "c-1:2");
    expect(call.request).toEqual({
      tool: "issue_refund",
      input: { orderId: "order-1", amountCents: 5_000 },
    });
    expect(shop.refunds().size).toBe(0);

    await run.signal(decision, { callId: call.callId, approved: true });

    const result = await run.result();
    expect(result.status).toBe("answered");
    expect(result.answer).toBe("Done: refunded 5000 cents of order-1.");
    expect([...shop.refunds()]).toEqual([["c-1:2", 5_000]]);
    expect(modelCalls).toBe(3);
  });

  it("lets an instruction and a refusal steer the model to another refund", async () => {
    const run = await start();
    const first = await pendingCall(run, "c-1:2");
    expect(await run.update(instruct, "refund half of it")).toBe(3);
    await run.signal(decision, { callId: first.callId, approved: false, reason: "too much" });
    const second = await pendingCall(run, "c-1:3");
    expect(second.request.input.amountCents).toBe(2_500);

    await run.signal(decision, { callId: second.callId, approved: true });

    const { conversation } = await run.result();
    expect(
      conversation.map((message) => (message.role === "tool" ? message.outcome : message.role)),
    ).toEqual(["user", "done", "user", "refused", "done", "assistant"]);
    expect([...shop.refunds()]).toEqual([["c-1:3", 2_500]]);
  });

  it("ignores a decision about a call that is not the pending one", async () => {
    const run = await start();
    await pendingCall(run, "c-1:2");
    await run.signal(decision, { callId: "c-1:1", approved: true });
    await run.signal(decision, { callId: "c-1:2", approved: false });

    expect((await run.result()).answer).toBe("The refund of order-1 was not approved.");
    expect(shop.refunds().size).toBe(0);
  });

  it("rejects an empty instruction without touching the conversation", async () => {
    const run = await start();
    await pendingCall(run, "c-1:2");
    await expect(run.update(instruct, " ")).rejects.toMatchObject({ code: "update_rejected" });
    expect((await run.query(progress)).conversation).toHaveLength(2);
  });

  it("stops a model that never answers after its last turn", async () => {
    const run = await start(
      { maxTurns: 3 },
      {
        next: () =>
          Promise.resolve({
            type: "tool",
            request: { tool: "lookup_order", input: { orderId: "order-1" } },
          }),
      },
    );
    expect(await run.result()).toMatchObject({ status: "out_of_turns", answer: null });
    expect(modelCalls).toBe(3);
  });
});
