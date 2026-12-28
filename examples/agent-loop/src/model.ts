/**
 * A tool call the model asks for. Nothing has run yet: the workflow decides
 * when, and whether a person has to agree first.
 */
export interface ToolRequest {
  readonly tool: string;
  readonly input: ToolInput;
}

/**
 * The arguments of the tools of this example. `amountCents` is only read by
 * `issue_refund`.
 */
export interface ToolInput {
  readonly orderId: string;
  readonly amountCents?: number;
}

/**
 * One entry of the conversation, in the order it happened. A `tool` message
 * holds the outcome of the call it names; `refused` means a person said no.
 */
export type Message =
  | { readonly role: "user"; readonly text: string }
  | { readonly role: "assistant"; readonly text: string }
  | {
      readonly role: "tool";
      readonly callId: string;
      readonly request: ToolRequest;
      readonly outcome: "done" | "refused";
      readonly output: string;
    };

/**
 * What the model wants next: a tool call, or the answer that ends the loop.
 */
export type ModelTurn =
  | { readonly type: "tool"; readonly request: ToolRequest }
  | { readonly type: "answer"; readonly text: string };

/**
 * The language model the agent talks to. A real provider implements this one
 * method; it gets the whole conversation because the model keeps no state.
 */
export interface Model {
  next(conversation: readonly Message[], signal?: AbortSignal): Promise<ModelTurn>;
}

/**
 * A model that needs no API key: a support agent for refunds that follows
 * fixed rules. It looks the order up, asks for a refund of the full price, or
 * of half when a user message says "half", and answers. After a refusal it
 * asks again only when the conversation leads to another amount.
 */
export function createScriptedModel(): Model {
  return {
    next: (conversation) => Promise.resolve(scriptedTurn(conversation)),
  };
}

function scriptedTurn(conversation: readonly Message[]): ModelTurn {
  const userText = conversation
    .filter((message) => message.role === "user")
    .map((message) => message.text)
    .join("\n");
  const orderId = /\border-\d+\b/.exec(userText)?.[0];
  if (orderId === undefined) {
    return { type: "answer", text: "Which order is this about?" };
  }
  const calls = conversation.filter((message) => message.role === "tool");
  const lookup = calls.find((call) => call.request.tool === "lookup_order");
  if (lookup === undefined) {
    return { type: "tool", request: { tool: "lookup_order", input: { orderId } } };
  }
  const refunds = calls.filter((call) => call.request.tool === "issue_refund");
  const done = refunds.find((call) => call.outcome === "done");
  if (done !== undefined) {
    return { type: "answer", text: `Done: ${done.output}.` };
  }
  const price = Number(/\d+/.exec(lookup.output.replace(orderId, ""))?.[0]);
  if (!Number.isInteger(price)) {
    return { type: "answer", text: `I cannot refund this: ${lookup.output}.` };
  }
  const amountCents = /\bhalf\b/i.test(userText) ? Math.floor(price / 2) : price;
  if (refunds.some((call) => call.request.input.amountCents === amountCents)) {
    return { type: "answer", text: `The refund of ${orderId} was not approved.` };
  }
  return { type: "tool", request: { tool: "issue_refund", input: { orderId, amountCents } } };
}
