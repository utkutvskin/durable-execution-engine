import { identityPayloadCodec, systemClock, type Pool } from "@dee/core";
import { createOperations } from "./operations.ts";
import { createBatchCommands } from "./run-service/batch-commands.ts";
import { createDeadLetterCommands } from "./run-service/dead-letters.ts";
import { createEventCommands } from "./run-service/event-commands.ts";
import { createPayloadCommands } from "./run-service/payload-commands.ts";
import { createReadRouter } from "./run-service/read-router.ts";
import { createResetCommands } from "./run-service/reset-commands.ts";
import { createRunCommands } from "./run-service/run-commands.ts";
import { createRunReads } from "./run-service/run-reads.ts";
import { createRunStarts } from "./run-service/run-starts.ts";
import type { RunService, RunServiceOptions } from "./run-service/contract.ts";

export * from "./run-service/contract.ts";

/**
 * Creates a `RunService` over `pool`.
 */
export function createRunService(pool: Pool, options: RunServiceOptions): RunService {
  const clock = options.clock ?? systemClock;
  const router = createReadRouter(pool, {
    clock,
    readPool: options.readPool,
    readYourWritesMs: options.readYourWritesMs,
  });
  const operations = createOperations(pool, {
    queueName: options.queueName,
    clock,
    payloadCodec: options.payloadCodec ?? identityPayloadCodec,
  });
  return {
    ...operations,
    ...createPayloadCommands(options),
    ...createRunStarts(pool, options, router),
    ...createRunReads(pool, router, operations),
    ...createDeadLetterCommands(pool),
    ...createRunCommands(pool, options, router),
    ...createEventCommands(pool, options),
    ...createResetCommands(pool, options, router),
    ...createBatchCommands(pool, options, router),
  };
}
