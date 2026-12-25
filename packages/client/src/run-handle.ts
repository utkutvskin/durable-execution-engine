import type { QueryDefinition, SignalDefinition, SignalReceipt, UpdateReference } from "@dee/core";
import { rateLimitWaitMs } from "./api-call.ts";
import { RunNotCompletedError, WaitTimeoutError } from "./errors.ts";
import { createRunChain, runPath, type RunState } from "./run-chain.ts";
import { runUpdate, type RunHandleParts, type UpdateCallOptions } from "./run-update.ts";

/**
 * The arguments that follow a definition: its argument, which may be left
 * out when its type allows `undefined`, and the options of the call.
 */
export type CallArguments<TArgument, TOptions> = undefined extends TArgument
  ? [argument?: TArgument, options?: TOptions]
  : [argument: TArgument, options?: TOptions];

/**
 * Options of `RunHandle.result()`. Without `timeoutMs` it waits for as long
 * as the run is open. The wait starts by asking every 50 ms and slows down
 * to one request per `maxPollMs` (default 1000).
 */
export interface ResultOptions {
  readonly timeoutMs?: number;
  readonly maxPollMs?: number;
}

/**
 * Options of `RunHandle.signal()`. A second signal with the same `signalId`
 * is not recorded again.
 */
export interface SignalCallOptions {
  readonly signalId?: string;
}

/**
 * One run, addressed through the definitions of its workflow. Payloads
 * travel as JSON, so a value arrives as JSON would carry it: a `Date` in a
 * result is a string.
 *
 * A workflow that continues as new is followed: every method acts on the
 * current run of the chain, while `runId` stays the id the handle was made
 * with. A request the api refuses rejects with `ApiError`.
 */
export interface RunHandle<TResult = unknown> {
  readonly runId: string;
  readonly workflowType: string;
  /**
   * Waits for the run to close and resolves with what the workflow
   * returned. Rejects with `RunNotCompletedError` when it ended any other
   * way and with `WaitTimeoutError` after `timeoutMs`. A result the server's
   * payload codec encoded is decoded through the api, which also masks the
   * fields the server is configured to mask.
   */
  result(options?: ResultOptions): Promise<TResult>;
  /**
   * Sends a signal and resolves once it is recorded.
   */
  signal<TPayload>(
    signal: SignalDefinition<TPayload>,
    ...args: CallArguments<TPayload, SignalCallOptions>
  ): Promise<SignalReceipt>;
  /**
   * Answers a query from the current state of the run. Writes nothing. The
   * api process needs the workflow's code.
   */
  query<TArgument, TAnswer>(
    query: QueryDefinition<TArgument, TAnswer>,
    ...args: CallArguments<TArgument, never>
  ): Promise<TAnswer>;
  /**
   * Sends an update and resolves with what its handler returned. An update
   * the validator rejected is an `ApiError` with code `update_rejected`; one
   * that was accepted and failed is an `UpdateFailedError`. The api process
   * needs the workflow's code.
   */
  update<TArgument, TAnswer>(
    update: UpdateReference<TArgument, TAnswer>,
    ...args: CallArguments<TArgument, UpdateCallOptions>
  ): Promise<TAnswer>;
  /**
   * Requests cancellation. The run still runs its compensations, so
   * `result()` rejects with status `CANCELLED` a little later.
   */
  cancel(reason?: string): Promise<void>;
  /**
   * Describes the run, the current one when it continued as new.
   */
  describe(): Promise<RunState>;
}

const FIRST_POLL_MS = 50;
const DEFAULT_MAX_POLL_MS = 1000;
const PAYLOAD_ENVELOPE_KEY = "$dee_codec";

function isEncoded(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>)[PAYLOAD_ENVELOPE_KEY] === "string"
  );
}

/**
 * Creates the handle of the run `runId`. Nothing is requested until one of
 * its methods is called.
 */
export function createRunHandle<TResult>(
  parts: RunHandleParts,
  workflowType: string,
  runId: string,
): RunHandle<TResult> {
  const { call, now, sleep } = parts;
  const chain = createRunChain(call, runId);

  async function waitForClose(options: ResultOptions): Promise<RunState> {
    const { timeoutMs = Infinity, maxPollMs = DEFAULT_MAX_POLL_MS } = options;
    const deadline = now() + timeoutMs;
    let pollMs = Math.min(FIRST_POLL_MS, maxPollMs);
    for (;;) {
      let waitMs = pollMs;
      try {
        const run = await chain.describe();
        if (run.status !== "RUNNING") {
          return run;
        }
        pollMs = Math.min(pollMs * 2, maxPollMs);
      } catch (error) {
        const limitedMs = rateLimitWaitMs(error);
        if (limitedMs === undefined) {
          throw error;
        }
        waitMs = Math.max(pollMs, limitedMs);
      }
      const remaining = deadline - now();
      if (remaining <= 0) {
        throw new WaitTimeoutError(`run ${chain.currentRunId()}`, timeoutMs);
      }
      await sleep(Math.min(waitMs, remaining));
    }
  }

  async function decoded(value: unknown): Promise<unknown> {
    if (!isEncoded(value)) {
      return value;
    }
    const answer = (await call("POST", "/v1/codec/decode", { payloads: [value] })) as {
      readonly payloads: readonly unknown[];
    };
    return answer.payloads[0];
  }

  return {
    runId,
    workflowType,
    async result(options = {}) {
      const run = await waitForClose(options);
      if (run.status !== "COMPLETED") {
        throw new RunNotCompletedError(run.runId, run.status, run.error ?? undefined);
      }
      return (await decoded(run.result)) as TResult;
    },
    async signal(signal, ...[payload, options = {}]) {
      return (await call("POST", runPath(runId, "/signal"), {
        name: signal.signalName,
        payload,
        signalId: options.signalId,
      })) as SignalReceipt;
    },
    async query<TArgument, TAnswer>(
      query: QueryDefinition<TArgument, TAnswer>,
      ...[argument]: CallArguments<TArgument, never>
    ) {
      await chain.describe();
      const search =
        argument === undefined ? "" : `?argument=${encodeURIComponent(JSON.stringify(argument))}`;
      const answer = (await call(
        "GET",
        runPath(chain.currentRunId(), `/queries/${encodeURIComponent(query.queryName)}${search}`),
      )) as { readonly result: TAnswer };
      return answer.result;
    },
    async update<TArgument, TAnswer>(
      update: UpdateReference<TArgument, TAnswer>,
      ...[argument, options = {}]: CallArguments<TArgument, UpdateCallOptions>
    ) {
      return (await runUpdate(parts, chain, update.updateName, argument, options)) as TAnswer;
    },
    async cancel(reason) {
      await chain.onOpenRun((openRunId) => call("POST", runPath(openRunId, "/cancel"), { reason }));
    },
    describe: () => chain.describe(),
  };
}
