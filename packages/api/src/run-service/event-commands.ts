import { type Pool, identityPayloadCodec } from "@dee/core";
import { createEventService } from "@dee/core/internal";
import type { RunService, RunServiceOptions } from "./contract.ts";
import { assertKnownType } from "./known-types.ts";

/**
 * Sending external events and managing the triggers that start runs on them.
 */
export function createEventCommands(
  pool: Pool,
  options: RunServiceOptions,
): Pick<RunService, "sendEvent" | "createEventTrigger" | "listEventTriggers"> {
  const events = createEventService(pool);
  const payloadCodec = options.payloadCodec ?? identityPayloadCodec;

  return {
    async sendEvent(namespaceId, input) {
      return events.sendEvent(
        namespaceId,
        input.payload === undefined
          ? input
          : { ...input, payload: payloadCodec.encode(input.payload) },
      );
    },

    async createEventTrigger(namespaceId, input) {
      assertKnownType(options.workflows, input.workflowType);
      return events.createTrigger(namespaceId, {
        ...input,
        queueName: input.queueName ?? options.queueName,
      });
    },

    async listEventTriggers(namespaceId) {
      return events.listTriggers(namespaceId);
    },
  };
}
