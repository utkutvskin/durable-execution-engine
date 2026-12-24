import { createRunReset } from "@dee/core/internal";
import { systemClock, type Pool } from "@dee/core";
import type { RunService, RunServiceOptions } from "./contract.ts";
import { assertOwned } from "./run-rows.ts";
import { runKey, namespaceKey, type ReadRouter } from "./read-router.ts";

/**
 * Resetting and forking runs.
 */
export function createResetCommands(
  pool: Pool,
  options: RunServiceOptions,
  router: ReadRouter,
): Pick<RunService, "resetRun" | "forkRun" | "listResetPoints"> {
  const resets = createRunReset(pool, { clock: options.clock ?? systemClock });

  return {
    async resetRun(namespaceId, runId, input) {
      await assertOwned(pool, namespaceId, runId);
      const receipt = await resets.resetRun({
        runId,
        point: input.point,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      });
      router.remember(runKey(runId), runKey(receipt.runId), namespaceKey(namespaceId));
      return receipt;
    },

    async forkRun(namespaceId, runId, input) {
      await assertOwned(pool, namespaceId, runId);
      const receipt = await resets.forkRun({
        runId,
        point: input.point,
        ...(input.workflowType === undefined ? {} : { workflowType: input.workflowType }),
      });
      router.remember(runKey(receipt.runId), namespaceKey(namespaceId));
      return receipt;
    },

    async listResetPoints(namespaceId, runId) {
      await assertOwned(pool, namespaceId, runId);
      return resets.listResetPoints(runId);
    },
  };
}
