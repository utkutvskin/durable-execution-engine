import { withTransaction, jsonCodec, type Pool, identityPayloadCodec } from "@dee/core";
import {
  listBatchOperations,
  listBatchTargets,
  readBatchOperation,
  startBatchOperationOnClient,
  BatchOperationNotFoundError,
  type BatchOperation,
} from "@dee/core/internal";
import type { RunService, RunServiceOptions } from "./contract.ts";
import { namespaceKey, type ReadRouter } from "./read-router.ts";

/**
 * Starting and reading batch operations.
 */
export function createBatchCommands(
  pool: Pool,
  options: RunServiceOptions,
  router: ReadRouter,
): Pick<RunService, "startBatch" | "listBatches" | "getBatch" | "listBatchTargets"> {
  const payloadCodec = options.payloadCodec ?? identityPayloadCodec;

  async function ownedBatch(namespaceId: string, batchId: string): Promise<BatchOperation> {
    const batch = await readBatchOperation(pool, batchId, namespaceId);
    if (batch === undefined) {
      throw new BatchOperationNotFoundError(batchId);
    }
    return batch;
  }

  return {
    async startBatch(namespaceId, input) {
      const batch = await withTransaction(pool, (client) =>
        startBatchOperationOnClient(client, jsonCodec, {
          ...input,
          namespaceId,
          queueName: options.queueName,
          signal:
            input.signal === undefined
              ? undefined
              : {
                  name: input.signal.name,
                  payload: payloadCodec.encode(input.signal.payload ?? null),
                },
        }),
      );
      router.remember(namespaceKey(namespaceId));
      return batch;
    },

    async listBatches(namespaceId, limit) {
      return listBatchOperations(pool, namespaceId, limit);
    },

    async getBatch(namespaceId, batchId) {
      return ownedBatch(namespaceId, batchId);
    },

    async listBatchTargets(namespaceId, batchId, page) {
      await ownedBatch(namespaceId, batchId);
      return listBatchTargets(pool, batchId, page);
    },
  };
}
