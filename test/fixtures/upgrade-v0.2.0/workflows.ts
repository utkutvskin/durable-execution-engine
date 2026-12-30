import { defineStep, defineUpdate, defineWorkflow } from "../../../packages/core/src/index.ts";
import type {
  AnyStepDefinition,
  AnyWorkflowDefinition,
} from "../../../packages/worker/src/index.ts";

/**
 * The type of every workflow the v0.2.0 upgrade fixture leaves behind. The
 * same definitions are registered by the v0.2.0 engine that recorded the
 * fixture and by the current engine that finishes its runs, so this file
 * only uses API that both versions share.
 */
export const UPGRADE_WORKFLOW_TYPES = {
  approval: "upgrade.approval",
  sleeper: "upgrade.sleeper",
  parent: "upgrade.parent",
  retrying: "upgrade.retrying",
  payment: "upgrade.payment",
  tally: "upgrade.tally",
  exporter: "upgrade.exporter",
  simple: "upgrade.simple",
} as const;

/**
 * The event `upgrade.payment` waits for, addressed by the order.
 */
export const PAYMENT_EVENT = "upgrade.paid";

/**
 * The update that adds to `upgrade.tally`, which completes once its total
 * reaches `TALLY_TARGET`.
 */
export const TALLY_UPDATE = "add";

/**
 * The total at which `upgrade.tally` completes.
 */
export const TALLY_TARGET = 3;

/**
 * The last row `upgrade.export` heartbeats before it hangs in the recorder.
 */
export const EXPORTED_ROWS = 40;

/**
 * The duration of the durable sleep of `upgrade.sleeper`, the first retry
 * interval of `upgrade.flaky` and the debounce window of the pending start,
 * long enough to be pending when the recorder dumps the database and over by
 * the time the upgrade test runs.
 */
export const UPGRADE_WAIT_MS = 30_000;

/**
 * Options of `createUpgradeDefinitions`. `recording` makes `upgrade.flaky`
 * throw, which leaves a step waiting for its retry, and `upgrade.export`
 * hang after its heartbeat, which leaves a step leased by a dead worker.
 * `calls` counts every handler call by step type. `resumedFrom` collects the
 * heartbeat details each call of `upgrade.export` started with.
 */
export interface UpgradeDefinitionOptions {
  readonly recording: boolean;
  readonly calls: Map<string, number>;
  readonly resumedFrom?: unknown[];
}

/**
 * The workflows and steps of the v0.2.0 upgrade fixture, ready for
 * `startEngine`.
 */
export interface UpgradeDefinitions {
  readonly workflows: readonly AnyWorkflowDefinition[];
  readonly steps: readonly AnyStepDefinition[];
}

/**
 * Builds the workflows and steps of the v0.2.0 upgrade fixture.
 */
export function createUpgradeDefinitions(options: UpgradeDefinitionOptions): UpgradeDefinitions {
  const count = (stepType: string): void => {
    options.calls.set(stepType, (options.calls.get(stepType) ?? 0) + 1);
  };
  const reserve = defineStep<{ order: string }, string>("upgrade.reserve", {
    handler: ({ order }) => {
      count("upgrade.reserve");
      return `reserved ${order}`;
    },
  });
  const capture = defineStep<{ order: string; approver: string }, string>("upgrade.capture", {
    handler: ({ order, approver }) => {
      count("upgrade.capture");
      return `captured ${order} for ${approver}`;
    },
  });
  const flaky = defineStep<{ order: string }, string>("upgrade.flaky", {
    retry: { initialIntervalMs: UPGRADE_WAIT_MS, maxAttempts: 5, jitter: 0 },
    handler: ({ order }) => {
      count("upgrade.flaky");
      if (options.recording) {
        throw new Error(`the ledger is down for ${order}`);
      }
      return `booked ${order}`;
    },
  });
  const exportRows = defineStep<{ order: string }, string>("upgrade.export", {
    handler: async ({ order }, context) => {
      count("upgrade.export");
      options.resumedFrom?.push(context.heartbeatDetails);
      if (options.recording) {
        context.heartbeat({ rows: EXPORTED_ROWS });
        await new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => {
            resolve();
          });
        });
        throw new Error(`the export of ${order} was aborted`);
      }
      return `exported ${order}`;
    },
  });

  const approval = defineWorkflow(
    UPGRADE_WORKFLOW_TYPES.approval,
    async (ctx, input: { order: string }) => {
      const reserved = await ctx.step(reserve, input);
      const decision = await ctx.waitForSignal<{ approver: string }>("approve");
      const captured = await ctx.step(capture, {
        order: input.order,
        approver: decision.approver,
      });
      return { reserved, captured };
    },
  );
  const sleeper = defineWorkflow(
    UPGRADE_WORKFLOW_TYPES.sleeper,
    async (ctx, input: { order: string }) => {
      const reserved = await ctx.step(reserve, input);
      await ctx.sleep(UPGRADE_WAIT_MS);
      const captured = await ctx.step(capture, { order: input.order, approver: "timer" });
      return { reserved, captured };
    },
  );
  const parent = defineWorkflow(
    UPGRADE_WORKFLOW_TYPES.parent,
    async (ctx, input: { order: string }) => {
      const reserved = await ctx.step(reserve, input);
      const child = await ctx.executeChild(approval, { order: `${input.order}-child` });
      return { reserved, child: child.captured };
    },
  );
  const retrying = defineWorkflow(
    UPGRADE_WORKFLOW_TYPES.retrying,
    async (ctx, input: { order: string }) => ({ booked: await ctx.step(flaky, input) }),
  );
  const payment = defineWorkflow(
    UPGRADE_WORKFLOW_TYPES.payment,
    async (ctx, input: { order: string }) => {
      const reserved = await ctx.step(reserve, input);
      const paid = await ctx.waitForEvent<{ by: string }>(PAYMENT_EVENT, { match: input.order });
      return { reserved, paidBy: paid.by };
    },
  );
  const tally = defineWorkflow(
    UPGRADE_WORKFLOW_TYPES.tally,
    async (ctx, input: { order: string }) => {
      let total = 0;
      ctx.setUpdateHandler(
        defineUpdate<number, number>(TALLY_UPDATE, {
          handler: (amount) => {
            total += amount;
            return total;
          },
        }),
      );
      await ctx.condition(() => total >= TALLY_TARGET);
      return { order: input.order, total };
    },
  );
  const exporter = defineWorkflow(
    UPGRADE_WORKFLOW_TYPES.exporter,
    async (ctx, input: { order: string }) => ({ exported: await ctx.step(exportRows, input) }),
  );
  const simple = defineWorkflow(
    UPGRADE_WORKFLOW_TYPES.simple,
    async (ctx, input: { order: string }) => ({ reserved: await ctx.step(reserve, input) }),
  );

  return {
    workflows: [approval, sleeper, parent, retrying, payment, tally, exporter, simple],
    steps: [reserve, capture, flaky, exportRows],
  };
}
