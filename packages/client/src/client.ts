import type { SearchAttributes, WorkflowDefinition } from "@dee/core";
import { createApiCall, systemSleep, type ClientOptions } from "./api-call.ts";
import { createRunHandle, type CallArguments, type RunHandle } from "./run-handle.ts";
import type { RunHandleParts } from "./run-update.ts";

/**
 * Options of `Client.start()`. A repeated `idempotencyKey` returns a handle
 * of the run the first start created, for `idempotencyTtlMs` when it is
 * given.
 */
export interface StartOptions {
  readonly idempotencyKey?: string;
  readonly idempotencyTtlMs?: number;
  readonly runTimeoutMs?: number;
  readonly executionTimeoutMs?: number;
  readonly searchAttributes?: SearchAttributes;
  readonly memo?: unknown;
  /**
   * Orders the run's tasks, higher first (default 0).
   *
   * @experimental
   */
  readonly priority?: number;
}

/**
 * Starts runs over the http api and addresses them, typed from the
 * definitions of their workflows.
 */
export interface Client {
  /**
   * Starts a run of `workflow` and resolves with its handle once the run is
   * recorded. The input may be left out when its type allows `undefined`.
   */
  start<TInput, TResult>(
    workflow: WorkflowDefinition<TInput, TResult>,
    ...args: CallArguments<TInput, StartOptions>
  ): Promise<RunHandle<TResult>>;
  /**
   * The handle of a run that was started before, here or anywhere else.
   * `workflow` types it and is not checked against the run. Sends no
   * request.
   */
  handle<TInput, TResult>(
    workflow: WorkflowDefinition<TInput, TResult>,
    runId: string,
  ): RunHandle<TResult>;
}

/**
 * Creates a client of the api at `baseUrl`. `apiKey` needs the `operate`
 * scope to start and change runs; a `read` key can describe them, query them
 * and wait for their results.
 */
export function createClient(options: ClientOptions): Client {
  const parts: RunHandleParts = {
    call: createApiCall(options),
    now: options.now ?? Date.now,
    sleep: options.sleep ?? systemSleep,
  };
  return {
    async start<TInput, TResult>(
      workflow: WorkflowDefinition<TInput, TResult>,
      ...[input, startOptions = {}]: CallArguments<TInput, StartOptions>
    ) {
      const { idempotencyKey, ...settings } = startOptions;
      const answer = (await parts.call(
        "POST",
        "/v1/runs",
        { ...settings, workflowType: workflow.workflowType, input },
        idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey },
      )) as { readonly run: { readonly runId: string } };
      return createRunHandle<TResult>(parts, workflow.workflowType, answer.run.runId);
    },
    handle<TInput, TResult>(workflow: WorkflowDefinition<TInput, TResult>, runId: string) {
      return createRunHandle<TResult>(parts, workflow.workflowType, runId);
    },
  };
}
