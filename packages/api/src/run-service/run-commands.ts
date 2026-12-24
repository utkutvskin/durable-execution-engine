import {
  createWorkflowRegistry,
  systemClock,
  systemRandomSource,
  type Pool,
  identityPayloadCodec,
} from "@dee/core";
import {
  createRunControl,
  createRunInteractions,
  type RunControl,
  type RunInteractions,
} from "@dee/core/internal";
import type { RunService, RunServiceOptions } from "./contract.ts";
import { assertOwned } from "./run-rows.ts";
import { runKey, namespaceKey, type ReadRouter } from "./read-router.ts";
import { assertKnownType } from "./known-types.ts";

/**
 * Acting on one run: signals, updates, queries, cancellation and termination.
 */
export function createRunCommands(
  pool: Pool,
  options: RunServiceOptions,
  router: ReadRouter,
): Pick<
  RunService,
  "signalRun" | "signalWithStart" | "updateRun" | "queryRun" | "cancelRun" | "terminateRun"
> {
  const interactions: RunInteractions = createRunInteractions(pool, {
    workflows: options.workflows ?? createWorkflowRegistry(),
    clock: systemClock,
    random: systemRandomSource,
    payloadCodec: options.payloadCodec ?? identityPayloadCodec,
    ...(options.updateWait === undefined ? {} : { updateWait: options.updateWait }),
  });
  const control: RunControl = createRunControl(pool);

  return {
    async signalRun(namespaceId, runId, signalName, payload, signalId) {
      await assertOwned(pool, namespaceId, runId);
      const receipt = await interactions.signalRun(runId, signalName, payload, { signalId });
      router.remember(runKey(runId));
      return receipt;
    },

    async signalWithStart(namespaceId, request) {
      assertKnownType(options.workflows, request.workflowType);
      const receipt = await interactions.signalWithStart({
        namespaceId,
        workflowType: request.workflowType,
        workflowKey: request.workflowKey,
        input: request.input ?? null,
        queueName: options.queueName,
        signalName: request.signalName,
        payload: request.payload ?? null,
        signalId: request.signalId,
      });
      router.remember(runKey(receipt.runId), namespaceKey(namespaceId));
      return receipt;
    },

    async updateRun(namespaceId, runId, updateName, argument, updateOptions) {
      await assertOwned(pool, namespaceId, runId);
      router.remember(runKey(runId));
      return interactions.updateRun(runId, updateName, argument, updateOptions);
    },

    async queryRun(namespaceId, runId, queryName, argument) {
      await assertOwned(pool, namespaceId, runId);
      return interactions.queryRun(runId, queryName, argument);
    },

    async cancelRun(namespaceId, runId, reason) {
      await assertOwned(pool, namespaceId, runId);
      router.remember(runKey(runId));
      return control.cancelRun(runId, reason);
    },

    async terminateRun(namespaceId, runId, reason) {
      await assertOwned(pool, namespaceId, runId);
      router.remember(runKey(runId));
      return control.terminateRun(runId, reason);
    },
  };
}
