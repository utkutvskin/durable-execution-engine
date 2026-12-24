import type { PayloadCodec, ClockSource, Pool, RateLimitRule, StepDefinition } from "@dee/core";
import {
  deferLeasedTask,
  requeueWithConcurrency,
  resolveConcurrency,
  resolveRateLimitBucket,
  type LeasedTask,
  type SharedRateLimiter,
  type ResolvedConcurrency,
} from "@dee/core/internal";
import { TaskReleasedError } from "../errors.ts";

interface StepPayload {
  readonly stepType: string;
  readonly input: unknown;
}

function readStepPayload(payload: unknown, codec: PayloadCodec): StepPayload | undefined {
  if (typeof payload !== "object" || payload === null) {
    return undefined;
  }
  const { stepType, input } = payload as { stepType?: unknown; input?: unknown };
  return typeof stepType === "string" ? { stepType, input: codec.decode(input) } : undefined;
}

/**
 * Options for `createTaskAdmission`. See `EngineTaskHandlerOptions`.
 */
export interface TaskAdmissionOptions {
  readonly pool: Pool;
  readonly queueName: string;
  readonly steps: ReadonlyMap<string, StepDefinition>;
  readonly clock: ClockSource;
  readonly payloadCodec: PayloadCodec;
  readonly rateLimiter: SharedRateLimiter;
  readonly queueRateLimit?: RateLimitRule | undefined;
}

/**
 * Decides whether a leased task may run now. A task that may not goes back to
 * the queue and the call throws a `TaskReleasedError`.
 */
export interface TaskAdmission {
  /** Records the concurrency keys on the task and hands it back, so the next poll applies them. */
  releaseWithConcurrency(
    task: LeasedTask,
    keys: { readonly run?: ResolvedConcurrency; readonly step?: ResolvedConcurrency },
  ): Promise<never>;
  /** Admits a step task once its concurrency key is recorded and its rate limits have a slot. */
  admitStep(task: LeasedTask): Promise<void>;
}

/**
 * Creates a `TaskAdmission` over `pool`.
 */
export function createTaskAdmission(options: TaskAdmissionOptions): TaskAdmission {
  const { pool, queueName, steps, clock, payloadCodec, rateLimiter, queueRateLimit } = options;

  async function releaseWithConcurrency(
    task: LeasedTask,
    keys: { readonly run?: ResolvedConcurrency; readonly step?: ResolvedConcurrency },
  ): Promise<never> {
    const released = await requeueWithConcurrency(
      pool,
      { taskId: task.id, runId: task.runId, leaseToken: task.leaseToken, ...keys },
      { clock },
    );
    throw new TaskReleasedError(
      task.id,
      released ? "its concurrency key was recorded" : "its lease was lost",
    );
  }

  async function assignStepConcurrency(task: LeasedTask): Promise<void> {
    if (task.stepConcurrencyKey !== null) {
      return;
    }
    const payload = readStepPayload(task.payload, payloadCodec);
    const definition = payload === undefined ? undefined : steps.get(payload.stepType);
    if (payload === undefined || definition?.concurrency === undefined) {
      return;
    }
    const assigned = resolveConcurrency(
      `step "${payload.stepType}"`,
      definition.concurrency,
      payload.input as never,
    );
    await releaseWithConcurrency(task, { step: assigned });
  }

  function stepRateLimits(task: LeasedTask): [string, RateLimitRule][] {
    const payload = readStepPayload(task.payload, payloadCodec);
    const definition = payload === undefined ? undefined : steps.get(payload.stepType);
    const limits: [string, RateLimitRule][] = [];
    if (payload !== undefined && definition?.rateLimit !== undefined) {
      const bucket = resolveRateLimitBucket(
        `step "${payload.stepType}"`,
        `step:${payload.stepType}`,
        definition.rateLimit,
        payload.input as never,
      );
      limits.push([bucket, definition.rateLimit]);
    }
    if (queueRateLimit !== undefined) {
      limits.push([`queue:${queueName}`, queueRateLimit]);
    }
    return limits;
  }

  async function takeStepRateLimits(task: LeasedTask): Promise<void> {
    for (const [bucket, rule] of stepRateLimits(task)) {
      const decision = await rateLimiter.take(bucket, rule);
      if (!decision.allowed) {
        const visibleAt = new Date(clock.now().getTime() + decision.retryAfterMs);
        const released = await deferLeasedTask(
          pool,
          { taskId: task.id, leaseToken: task.leaseToken },
          visibleAt,
        );
        throw new TaskReleasedError(
          task.id,
          released
            ? `rate limit "${bucket}" is spent until ${visibleAt.toISOString()}`
            : "its lease was lost",
        );
      }
    }
  }

  return {
    releaseWithConcurrency,
    async admitStep(task) {
      await assignStepConcurrency(task);
      await takeStepRateLimits(task);
    },
  };
}
