import {
  defineQuery,
  defineSignal,
  defineUpdate,
  defineWorkflow,
  type WorkflowContext,
} from "@dee/core";
import type { Message, ToolRequest } from "./model.ts";
import { askModel, runTool } from "./steps.ts";

/**
 * How many turns the model gets when the input does not say.
 */
export const DEFAULT_MAX_TURNS = 10;

/**
 * The tools that wait for a person before they run.
 */
export const TOOLS_WITH_APPROVAL: ReadonlySet<string> = new Set(["issue_refund"]);

/**
 * The input of the `agent-loop` workflow. `conversationId` prefixes the ids
 * of the tool calls, so it has to be unique per conversation.
 */
export interface AgentInput {
  readonly conversationId: string;
  readonly request: string;
  readonly maxTurns?: number;
}

/**
 * How a conversation ended: with an answer, or because the model used all its
 * turns.
 */
export interface AgentResult {
  readonly status: "answered" | "out_of_turns";
  readonly answer: string | null;
  readonly conversation: readonly Message[];
}

/**
 * A tool call that waits for a person.
 */
export interface PendingCall {
  readonly callId: string;
  readonly request: ToolRequest;
}

/**
 * What a person decided about the call `callId`.
 */
export interface Decision {
  readonly callId: string;
  readonly approved: boolean;
  readonly reason?: string;
}

/**
 * What the `progress` query answers.
 */
export interface Progress {
  readonly conversation: readonly Message[];
  readonly pending: PendingCall | null;
}

/**
 * Approves or refuses the pending tool call. A decision about any other call
 * is ignored, so a late click cannot approve the next one.
 */
export const decision = defineSignal<Decision>("decision");

/**
 * Adds a user message to a running conversation. The model reads it on its
 * next turn. The result is the length of the conversation.
 */
export const instruct = defineUpdate<string, number>("instruct");

/**
 * The conversation so far and the call that waits for a decision.
 */
export const progress = defineQuery<undefined, Progress>("progress");

async function decisionAbout(ctx: WorkflowContext, callId: string): Promise<Decision> {
  for (;;) {
    const received = await ctx.waitForSignal(decision);
    if (received.callId === callId) {
      return received;
    }
  }
}

/**
 * The tool loop of an agent: ask the model, run the tool it wants, give it
 * the output, until it answers. Model calls and tool calls are steps, so a
 * crash repeats none that finished. A tool in
 * `TOOLS_WITH_APPROVAL` waits for a `decision` first, for as long as the
 * person takes, without holding a worker.
 */
export const agentLoop = defineWorkflow(
  "agent-loop",
  async (ctx, input: AgentInput): Promise<AgentResult> => {
    const conversation: Message[] = [{ role: "user", text: input.request }];
    let pending: PendingCall | null = null;

    ctx.setQueryHandler(progress, () => ({ conversation: [...conversation], pending }));
    ctx.setUpdateHandler(instruct, {
      validate: (text) => {
        if (typeof text !== "string" || text.trim() === "") {
          throw new Error("an instruction needs a text");
        }
      },
      handler: (text) => conversation.push({ role: "user", text }),
    });

    for (let turn = 1; turn <= (input.maxTurns ?? DEFAULT_MAX_TURNS); turn += 1) {
      const next = await ctx.step(askModel, [...conversation]);
      if (next.type === "answer") {
        conversation.push({ role: "assistant", text: next.text });
        return { status: "answered", answer: next.text, conversation };
      }
      const { request } = next;
      const callId = `${input.conversationId}:${String(turn)}`;
      if (TOOLS_WITH_APPROVAL.has(request.tool)) {
        pending = { callId, request };
        const { approved, reason } = await decisionAbout(ctx, callId);
        pending = null;
        if (!approved) {
          const output = reason ?? "no reason given";
          conversation.push({ role: "tool", callId, request, outcome: "refused", output });
          continue;
        }
      }
      const output = await ctx.step(runTool, { callId, request });
      conversation.push({ role: "tool", callId, request, outcome: "done", output });
    }
    return { status: "out_of_turns", answer: null, conversation };
  },
);
