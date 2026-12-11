import {
  createWorkflowRegistry,
  defineStep,
  defineUpdate,
  defineWorkflow,
  type WorkflowRegistry,
} from "@dee/core";
import type { EngineFlow, EngineFlowHooks } from "./engine-kit.ts";

/**
 * How many children one `family` run starts.
 */
export const FAMILY_SIZE = 3;

/**
 * The correlation key the `invoice` run of index `index` waits on.
 */
export function invoiceKey(index: number): string {
  return `invoice-${String(index)}`;
}

/**
 * The input of a `chain` run: it doubles `round`, adds that to `total` and
 * continues as new with the next round until `round` reaches `end`.
 */
export interface ChainInput {
  readonly round: number;
  readonly total: number;
  readonly end: number;
}

/**
 * The result a `chain` run that starts at round 1 with total 0 ends its
 * chain with: the sum of `2 * round` over every round.
 */
export function chainResult(end: number): number {
  return end * (end + 1);
}

/**
 * Builds the workflows of the model chaos flow, each over the step `bump`
 * (doubles its input; `hooks.onCheckpoint` runs at the start of every
 * attempt):
 *
 * - `family`: starts `FAMILY_SIZE` children `family-child` with the inputs
 *   `value` to `value + FAMILY_SIZE - 1` at once and returns the sum of
 *   their results; a child bumps its input once.
 * - `chain`: one bump per run of a continue-as-new chain (`ChainInput`).
 * - `tally`: accepts the update `add` until `count` updates arrived, then
 *   bumps their sum.
 * - `invoice`: bumps `value`, waits for the external event `paid` sent with
 *   the key `key` and returns the bumped value plus the event's payload.
 * - `pipeline`: three bumps in a row, each of the previous result.
 */
export function createModelFlow(hooks: EngineFlowHooks = {}): EngineFlow {
  const bump = defineStep<{ value: number }, number>("bump", {
    handler: async ({ value }) => {
      await hooks.onCheckpoint?.();
      return value * 2;
    },
  });
  const familyChild = defineWorkflow("family-child", (ctx, input: { value: number }) =>
    ctx.step<number>("bump", input),
  );
  const family = defineWorkflow("family", async (ctx, input: { value: number }) => {
    const results = await ctx.all(
      Array.from(
        { length: FAMILY_SIZE },
        (_, offset) => () =>
          ctx.executeChild<number>("family-child", { value: input.value + offset }),
      ),
    );
    return results.reduce((total, result) => total + result, 0);
  });
  const chain = defineWorkflow("chain", async (ctx, input: ChainInput) => {
    const total = input.total + (await ctx.step<number>("bump", { value: input.round }));
    if (input.round >= input.end) {
      return total;
    }
    return ctx.continueAsNew({ round: input.round + 1, total, end: input.end });
  });
  const tally = defineWorkflow("tally", async (ctx, input: { count: number }) => {
    const added: number[] = [];
    ctx.setUpdateHandler(
      defineUpdate<number, number>("add", {
        handler: (value) => {
          added.push(value);
          return added.length;
        },
      }),
    );
    await ctx.condition(() => added.length >= input.count);
    return ctx.step<number>("bump", { value: added.reduce((total, value) => total + value, 0) });
  });
  const invoice = defineWorkflow("invoice", async (ctx, input: { value: number; key: string }) => {
    const bumped = await ctx.step<number>("bump", { value: input.value });
    const paid = await ctx.waitForEvent<number>("paid", { match: input.key });
    return bumped + paid;
  });
  const pipeline = defineWorkflow("pipeline", async (ctx, input: { value: number }) => {
    const first = await ctx.step<number>("bump", input);
    const second = await ctx.step<number>("bump", { value: first });
    return ctx.step<number>("bump", { value: second });
  });
  return {
    workflows: [familyChild, family, chain, tally, invoice, pipeline],
    steps: [bump],
  };
}

/**
 * A registry with the workflows of the model flow, for a run service that
 * validates and waits for updates.
 */
export function createModelRegistry(): WorkflowRegistry {
  const registry = createWorkflowRegistry();
  for (const workflow of createModelFlow().workflows) {
    registry.register(workflow);
  }
  return registry;
}
