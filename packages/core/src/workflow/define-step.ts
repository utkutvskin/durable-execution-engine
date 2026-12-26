import type { z } from "zod";
import { validateConcurrencyRule, type ConcurrencyRule } from "../queue/concurrency-keys.ts";
import { resolveRetryPolicy, type RetryPolicy } from "../retry/retry-policy.ts";
import { validateRateLimitRule, type KeyedRateLimitRule } from "../quota/shared-rate-limiter.ts";
import { stepTypeOf } from "./define-signal.ts";
import { detachedStepContext, type StepContext, type StepHandler } from "./step-registry.ts";

/**
 * A step by its name and types, without a handler: what `defineStep(name)`
 * returns. A workflow runs it with `ctx.step(step, input)`, and
 * `defineStep(step, options)` gives it its handler, so workflow code can
 * share a typed definition with a handler that needs a database or a client
 * and is built elsewhere. `inputType` and `resultType` are type markers only
 * and are never set.
 */
export interface StepReference<TInput = unknown, TResult = unknown> {
  readonly stepType: string;
  readonly inputType?: (input: TInput) => void;
  readonly resultType?: TResult;
}

/**
 * A step registered under `stepType`: its handler, wrapped with whatever
 * input/output validation `defineStep` was given, plus the metadata a
 * worker needs to run it: its timeouts and its retry policy. Registering
 * `handler` with a `StepRegistry` is enough to get the validation too —
 * the registry itself stays unaware that it ever happened. Passed to
 * `ctx.step()` in place of the `stepType` string, it makes the compiler
 * check the input and the result type.
 *
 * `timeoutMs` is the start-to-close timeout of one attempt.
 * `scheduleToCloseTimeoutMs` bounds the whole step, every attempt and
 * every backoff, from the moment it was scheduled. `heartbeatTimeoutMs`
 * fails an attempt that went that long without a heartbeat. `concurrency`
 * limits how many executions with the same key, evaluated from the step's
 * input, run at once; an execution holds its slot while its task is leased.
 * `rateLimit` caps how many executions start per period across every
 * worker, per key when it has one (see `KeyedRateLimitRule`).
 */
export interface StepDefinition<TInput = unknown, TResult = unknown> extends StepReference<
  TInput,
  TResult
> {
  readonly handler: (input: TInput, context?: StepContext) => TResult | Promise<TResult>;
  readonly timeoutMs?: number;
  readonly scheduleToCloseTimeoutMs?: number;
  readonly heartbeatTimeoutMs?: number;
  readonly retry?: RetryPolicy;
  /**
   * Limits how many executions with the same key run at once (see `ConcurrencyRule`).
   *
   * @experimental
   */
  readonly concurrency?: ConcurrencyRule<TInput>;
  /**
   * Caps how many executions start per period (see `KeyedRateLimitRule`).
   *
   * @experimental
   */
  readonly rateLimit?: KeyedRateLimitRule<TInput>;
}

/**
 * The options `defineStep` accepts: the step's real implementation, plus
 * everything optional about its contract. `startToCloseTimeoutMs` is
 * another name for `timeoutMs`; give one of the two.
 */
export interface DefineStepOptions<TInput, TResult> {
  readonly handler: StepHandler<TInput, TResult>;
  readonly input?: z.ZodType<TInput>;
  readonly output?: z.ZodType<TResult>;
  readonly timeoutMs?: number;
  readonly startToCloseTimeoutMs?: number;
  readonly scheduleToCloseTimeoutMs?: number;
  readonly heartbeatTimeoutMs?: number;
  readonly retry?: Partial<RetryPolicy>;
  /**
   * Limits how many executions with the same key run at once (see `ConcurrencyRule`).
   *
   * @experimental
   */
  readonly concurrency?: ConcurrencyRule<TInput>;
  /**
   * Caps how many executions start per period (see `KeyedRateLimitRule`).
   *
   * @experimental
   */
  readonly rateLimit?: KeyedRateLimitRule<TInput>;
}

function checkPositive(stepType: string, name: string, value: number | undefined): void {
  if (value !== undefined && !(value > 0)) {
    throw new Error(`step "${stepType}" has a non-positive ${name} (${String(value)})`);
  }
}

/**
 * Names a step without its handler, for a definition that workflow code and
 * the module with the handler share. Give it its handler with
 * `defineStep(step, options)` and register what that returns: a worker
 * cannot run the reference itself.
 */
export function defineStep<TInput = unknown, TResult = unknown>(
  stepType: string,
): StepReference<TInput, TResult>;
/**
 * Gives `step`, declared by `defineStep(name)`, its handler and options. The
 * compiler checks the handler against the input and result types of `step`.
 * Everything else is as in `defineStep(stepType, options)`.
 */
export function defineStep<TInput, TResult>(
  step: StepReference<TInput, TResult>,
  options: DefineStepOptions<NoInfer<TInput>, NoInfer<TResult>>,
): StepDefinition<TInput, TResult>;
/**
 * Declares a step: pairs a `stepType` name with its handler, validating
 * the handler's input and output against `options.input` / `options.output`
 * when given (throwing a `ZodError` on a mismatch, before or after the
 * handler runs). Every timeout, when given, must be positive; they are
 * carried on the returned `StepDefinition` for a worker to enforce,
 * `defineStep` itself does not run anything on a timer. `retry`, when
 * given, is filled in from the default policy and validated with
 * `resolveRetryPolicy`. A concurrency limit that is not a positive integer
 * is rejected with `InvalidConcurrencyRuleError`, a malformed rate limit
 * with `InvalidRateLimitError`.
 */
export function defineStep<TInput = unknown, TResult = unknown>(
  stepType: string,
  options: DefineStepOptions<TInput, TResult>,
): StepDefinition<TInput, TResult>;
export function defineStep<TInput, TResult>(
  step: string | StepReference<TInput, TResult>,
  options?: DefineStepOptions<TInput, TResult>,
): StepReference<TInput, TResult> | StepDefinition<TInput, TResult> {
  const stepType = stepTypeOf(step);
  if (options !== undefined) {
    return implementStep(stepType, options);
  }
  if (stepType.length === 0) {
    throw new Error("a step needs a name");
  }
  return { stepType };
}

function implementStep<TInput, TResult>(
  stepType: string,
  options: DefineStepOptions<TInput, TResult>,
): StepDefinition<TInput, TResult> {
  if (options.timeoutMs !== undefined && options.startToCloseTimeoutMs !== undefined) {
    throw new Error(
      `step "${stepType}" gives both timeoutMs and startToCloseTimeoutMs, which are the same timeout`,
    );
  }
  const timeoutMs = options.timeoutMs ?? options.startToCloseTimeoutMs;
  checkPositive(stepType, "timeoutMs", timeoutMs);
  checkPositive(stepType, "scheduleToCloseTimeoutMs", options.scheduleToCloseTimeoutMs);
  checkPositive(stepType, "heartbeatTimeoutMs", options.heartbeatTimeoutMs);

  const handler = async (
    input: TInput,
    context: StepContext = detachedStepContext(),
  ): Promise<TResult> => {
    const validatedInput = options.input === undefined ? input : options.input.parse(input);
    const result = await options.handler(validatedInput, context);
    return options.output === undefined ? result : options.output.parse(result);
  };

  const retry = options.retry === undefined ? undefined : resolveRetryPolicy(options.retry);
  const concurrency =
    options.concurrency === undefined
      ? undefined
      : validateConcurrencyRule(`step "${stepType}"`, options.concurrency);
  const rateLimit =
    options.rateLimit === undefined
      ? undefined
      : validateRateLimitRule(`step "${stepType}"`, options.rateLimit);
  return {
    stepType,
    handler,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(options.scheduleToCloseTimeoutMs === undefined
      ? {}
      : { scheduleToCloseTimeoutMs: options.scheduleToCloseTimeoutMs }),
    ...(options.heartbeatTimeoutMs === undefined
      ? {}
      : { heartbeatTimeoutMs: options.heartbeatTimeoutMs }),
    ...(retry === undefined ? {} : { retry }),
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(rateLimit === undefined ? {} : { rateLimit }),
  };
}
