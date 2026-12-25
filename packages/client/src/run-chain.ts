import type { SearchAttributes } from "@dee/core";
import { ApiError, type ApiCall } from "./api-call.ts";
import type { RecordedFailure } from "./errors.ts";

/**
 * A run as the api describes it. `input` and `result` are as stored: with a
 * payload codec on the server they are encoded envelopes.
 */
export interface RunState {
  readonly runId: string;
  readonly workflowType: string;
  readonly status: string;
  readonly startedAt: string;
  readonly closedAt: string | null;
  readonly searchAttributes: SearchAttributes;
  readonly memo: unknown;
  readonly input: unknown;
  readonly result: unknown;
  readonly error: RecordedFailure | null;
  /** The next run of the chain, for a run that continued as new. */
  readonly continuedAsRunId?: string;
}

/**
 * Follows a run through its continue-as-new chain. It starts at the run it
 * was created with and moves on as it learns of later ones.
 */
export interface RunChain {
  /** The latest run of the chain seen so far. */
  currentRunId(): string;
  /** Moves to the last run of the chain and describes it. */
  describe(): Promise<RunState>;
  /**
   * Sends `request` to the latest run seen. When the api answers that this
   * run is closed and it continued as new, sends it to the run that took
   * over; a run that closed for good rejects with the api's error.
   */
  onOpenRun<T>(request: (openRunId: string) => Promise<T>): Promise<T>;
}

/**
 * The api path of a run, with `rest` after its id.
 */
export function runPath(runId: string, rest = ""): string {
  return `/v1/runs/${encodeURIComponent(runId)}${rest}`;
}

/**
 * Creates the chain that starts at `runId`. Sends no request.
 */
export function createRunChain(call: ApiCall, runId: string): RunChain {
  let currentRunId = runId;

  async function describe(): Promise<RunState> {
    for (;;) {
      const run = (await call("GET", runPath(currentRunId))) as RunState;
      if (run.status !== "CONTINUED_AS_NEW" || run.continuedAsRunId === undefined) {
        return run;
      }
      currentRunId = run.continuedAsRunId;
    }
  }

  async function onOpenRun<T>(request: (openRunId: string) => Promise<T>): Promise<T> {
    for (;;) {
      const addressed = currentRunId;
      try {
        return await request(addressed);
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== "run_closed") {
          throw error;
        }
        await describe();
        if (currentRunId === addressed) {
          throw error;
        }
      }
    }
  }

  return { currentRunId: () => currentRunId, describe, onOpenRun };
}
