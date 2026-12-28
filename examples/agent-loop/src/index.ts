import { createScriptedModel } from "./model.ts";
import { createInMemoryShop } from "./shop.ts";
import { createAgentSteps } from "./steps.ts";
import { agentLoop } from "./workflow.ts";

export { createScriptedModel } from "./model.ts";
export type { Message, Model, ModelTurn, ToolInput, ToolRequest } from "./model.ts";
export { createInMemoryShop } from "./shop.ts";
export type { InMemoryShop, Toolbox } from "./shop.ts";
export { askModel, createAgentSteps, runTool } from "./steps.ts";
export type { RunToolInput } from "./steps.ts";
export {
  DEFAULT_MAX_TURNS,
  TOOLS_WITH_APPROVAL,
  agentLoop,
  decision,
  instruct,
  progress,
} from "./workflow.ts";
export type { AgentInput, AgentResult, Decision, PendingCall, Progress } from "./workflow.ts";

/**
 * The workflows this module contributes to `wf dev --module`.
 */
export const workflows = [agentLoop];

/**
 * The steps this module contributes to `wf dev --module`: the scripted model
 * and a shop with two orders.
 */
export const steps = createAgentSteps(
  createScriptedModel(),
  createInMemoryShop({ "order-1": 5_000, "order-2": 12_000 }),
);
