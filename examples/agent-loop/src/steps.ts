import { defineStep, type StepDefinition } from "@dee/core";
import type { Message, Model, ModelTurn, ToolRequest } from "./model.ts";
import type { Toolbox } from "./shop.ts";

/**
 * What the tool step needs. `callId` is unique per call and stays the same
 * when the step is retried.
 */
export interface RunToolInput {
  readonly callId: string;
  readonly request: ToolRequest;
}

/**
 * Asks the model for its next turn. The answer is recorded, so a replay never
 * asks, or pays, twice.
 */
export const askModel = defineStep<readonly Message[], ModelTurn>("agent.ask-model");

/**
 * Runs one tool call and returns what the model gets to read.
 */
export const runTool = defineStep<RunToolInput, string>("agent.run-tool");

/**
 * Gives the steps of the agent their handlers over a model and a toolbox.
 */
export function createAgentSteps(model: Model, toolbox: Toolbox): readonly StepDefinition<never>[] {
  const ask = defineStep(askModel, {
    retry: { initialIntervalMs: 500, backoffCoefficient: 2, maxAttempts: 5 },
    handler: (conversation, context) => model.next(conversation, context.signal),
  });
  const run = defineStep(runTool, {
    handler: ({ callId, request }) => toolbox.run(callId, request),
  });
  return [ask, run];
}
