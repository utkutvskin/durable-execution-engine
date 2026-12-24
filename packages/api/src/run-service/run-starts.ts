import {
  jsonCodec,
  systemClock,
  type Pool,
  InvalidStartPolicyError,
  IdempotencyKeyConflictError,
  type PendingStart,
  identityPayloadCodec,
} from "@dee/core";
import {
  noopTracing,
  findStartedRun,
  startRun,
  validateStartPolicies,
  type StartRunOutcome,
} from "@dee/core/internal";
import {
  IdempotencyConflictError,
  type StartRunInput,
  type StartRunResult,
  type PendingStartDescription,
  type PendingStartResult,
  type RunService,
  type RunServiceOptions,
} from "./contract.ts";
import { toDescription, readRun } from "./run-rows.ts";
import { runKey, namespaceKey, type ReadRouter } from "./read-router.ts";
import { assertKnownType } from "./known-types.ts";

function toPendingDescription(pending: PendingStart): PendingStartDescription {
  return {
    runId: pending.runId,
    kind: pending.kind,
    key: pending.key,
    workflowType: pending.workflowType,
    fireAt: pending.fireAt === null ? null : pending.fireAt.toISOString(),
    startCount: pending.startCount,
  };
}

function asApiConflict(error: unknown): never {
  if (error instanceof IdempotencyKeyConflictError) {
    throw new IdempotencyConflictError(error.idempotencyKey, error.runId);
  }
  throw error;
}

/**
 * Starting runs, at once or through a debounce or singleton policy.
 */
export function createRunStarts(
  pool: Pool,
  options: RunServiceOptions,
  router: ReadRouter,
): Pick<RunService, "startRun" | "requestStart"> {
  const tracing = options.tracing ?? noopTracing;
  const clock = options.clock ?? systemClock;
  const payloadCodec = options.payloadCodec ?? identityPayloadCodec;

  async function requestStart(
    namespaceId: string,
    input: StartRunInput,
  ): Promise<StartRunResult | PendingStartResult> {
    assertKnownType(options.workflows, input.workflowType);
    validateStartPolicies(input);
    const request = {
      ...input,
      namespaceId,
      input: input.input ?? null,
      queueName: options.queueName,
    };
    const context = { now: clock.now(), codec: jsonCodec, payloadCodec };
    const earlier = await findStartedRun(pool, request, context).catch(asApiConflict);
    if (earlier?.kind === "existing") {
      return {
        created: false,
        run: toDescription(await readRun(pool, namespaceId, earlier.runId)),
      };
    }
    const span = tracing.startSpan("workflow.start", {
      parent: input.traceparent,
      kind: "server",
      attributes: { "dee.workflow.type": input.workflowType, "dee.namespace.id": namespaceId },
    });
    let outcome: StartRunOutcome;
    try {
      outcome = await startRun(
        pool,
        { ...request, traceparent: span.traceparent ?? null },
        context,
      );
    } catch (error) {
      span.recordError(error);
      span.end();
      return asApiConflict(error);
    }
    if (outcome.kind === "pending") {
      span.setAttributes({ "dee.start.pending": outcome.pending.kind });
      span.end();
      return { created: false, pending: toPendingDescription(outcome.pending) };
    }
    span.setAttributes(
      outcome.kind === "created"
        ? { "dee.run.id": outcome.runId }
        : { "dee.start.duplicate": true },
    );
    span.end();
    if (outcome.kind === "created") {
      router.remember(runKey(outcome.runId), namespaceKey(namespaceId));
    }
    return {
      created: outcome.kind === "created",
      run: toDescription(await readRun(pool, namespaceId, outcome.runId)),
    };
  }

  return {
    async startRun(namespaceId: string, input: StartRunInput): Promise<StartRunResult> {
      if (input.debounce !== undefined || input.singleton?.whenOpen === "queue") {
        throw new InvalidStartPolicyError(
          "startRun creates its run at once; a debounced or queued start goes through requestStart",
        );
      }
      const result = await requestStart(namespaceId, input);
      if ("pending" in result) {
        throw new Error("startRun recorded a pending start");
      }
      return result;
    },

    requestStart,
  };
}
