import { rateLimitWaitMs, type ApiCall } from "./api-call.ts";
import { UpdateFailedError, WaitTimeoutError, type RecordedFailure } from "./errors.ts";
import { runPath, type RunChain, type RunState } from "./run-chain.ts";

/**
 * Options of `RunHandle.update()`. `updateId` makes a repeated call wait
 * for the first one instead of applying the update twice; without it every
 * call is an update of its own. Without `timeoutMs` the call waits until the
 * handler finished or the run closed.
 */
export interface UpdateCallOptions {
  readonly updateId?: string;
  readonly timeoutMs?: number;
}

/**
 * What a handle needs from its client.
 */
export interface RunHandleParts {
  readonly call: ApiCall;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

type UpdateAnswer =
  | { readonly status: "completed"; readonly result?: unknown }
  | { readonly status: "failed"; readonly error: RecordedFailure }
  | { readonly status: "accepted" };

const UPDATE_WAIT_MS = 10_000;

/**
 * Sends an update to the open run of `chain` and waits for its outcome. The
 * api answers `accepted` when its own wait ended first; the update is then
 * sent again with the same id, which only waits for the first one.
 */
export async function runUpdate(
  parts: RunHandleParts,
  chain: RunChain,
  updateName: string,
  argument: unknown,
  options: UpdateCallOptions,
): Promise<unknown> {
  const { call, now, sleep } = parts;
  const { updateId = crypto.randomUUID(), timeoutMs = Infinity } = options;
  const deadline = now() + timeoutMs;
  let accepted = false;
  let runClosed = false;
  for (;;) {
    const remaining = Math.max(0, deadline - now());
    try {
      const waitMs = Math.ceil(Math.min(remaining, UPDATE_WAIT_MS));
      const answer = await chain.onOpenRun(
        async (openRunId) =>
          (await call("POST", runPath(openRunId, `/updates/${encodeURIComponent(updateName)}`), {
            argument,
            updateId,
            waitMs,
          })) as UpdateAnswer,
      );
      if (answer.status === "completed") {
        return answer.result;
      }
      if (answer.status === "failed") {
        throw new UpdateFailedError(updateName, updateId, answer.error);
      }
      if (runClosed) {
        throw new UpdateFailedError(updateName, updateId, {
          name: "RunClosedError",
          message: `run ${chain.currentRunId()} closed before the update finished`,
        });
      }
      accepted = true;
      const run = (await call("GET", runPath(chain.currentRunId()))) as RunState;
      runClosed = run.status !== "RUNNING";
    } catch (error) {
      const limitedMs = accepted ? rateLimitWaitMs(error) : undefined;
      if (limitedMs === undefined) {
        throw error;
      }
      await sleep(Math.min(limitedMs, remaining));
    }
    if (!runClosed && now() >= deadline) {
      throw new WaitTimeoutError(`update "${updateName}" (${updateId})`, timeoutMs);
    }
  }
}
