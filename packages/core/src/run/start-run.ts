import { isDeepStrictEqual } from "node:util";
import type { QueryResult, QueryResultRow } from "pg";
import { identityPayloadCodec, type PayloadCodec } from "../codec/payload-codec.ts";
import { jsonCodec, type Codec } from "../event-store/codec.ts";
import { CURRENT_EVENT_VERSION } from "../event-store/event-version.ts";
import { validateTimeoutMs } from "../timeouts/run-timeouts.ts";
import { validateMemo, validateSearchAttributes } from "../visibility/search-attributes.ts";
import { runStartedEvent } from "./insert-run.ts";
import { validatePriority } from "./priority.ts";
import {
  SingletonRunOpenError,
  validateStartPolicies,
  type PendingRunOptions,
  type PendingStart,
  type StartPolicies,
} from "./start-policies.ts";

/**
 * The SQLSTATE `start_run` raises when a refusing singleton start finds its
 * key open or queued. The error's detail is the open run id, or empty.
 */
export const SINGLETON_RUN_OPEN_SQLSTATE = "DEE02";

/**
 * Raised when a start reuses an idempotency key that already started a run
 * of a different workflow type or with a different input.
 */
export class IdempotencyKeyConflictError extends Error {
  readonly idempotencyKey: string;
  readonly runId: string;

  constructor(idempotencyKey: string, runId: string) {
    super(
      `idempotency key "${idempotencyKey}" already started run "${runId}" with a different workflow type or input`,
    );
    this.name = "IdempotencyKeyConflictError";
    this.idempotencyKey = idempotencyKey;
    this.runId = runId;
  }
}

/**
 * Anything `startRun` can send its one statement to: a pool, or a client
 * inside the caller's transaction.
 */
export interface StartRunExecutor {
  query<Row extends QueryResultRow>(text: string, values: unknown[]): Promise<QueryResult<Row>>;
}

/**
 * A start as every start path hands it to `startRun`: the run of
 * `workflowType` in the namespace `namespaceId` whose first workflow task
 * goes to `queueName`, with its start policies and run options.
 * `traceparent` is the trace context the run continues.
 */
export interface StartRunRequest extends StartPolicies, PendingRunOptions {
  readonly namespaceId: string;
  readonly workflowType: string;
  readonly input?: unknown;
  readonly queueName: string;
  readonly traceparent?: string | null | undefined;
}

/**
 * What `startRun` needs besides the request: `now` decides idempotency key
 * expiry and debounce windows, `codec` encodes the `run_started` event
 * (default `jsonCodec`) and `payloadCodec` encodes the input before it is
 * stored (default `identityPayloadCodec`).
 */
export interface StartRunContext {
  readonly now: Date;
  readonly codec?: Codec | undefined;
  readonly payloadCodec?: PayloadCodec | undefined;
}

/**
 * The outcome of `startRun`: a new run, the run the idempotency key started
 * before, or a start recorded to create its run later.
 */
export type StartRunOutcome =
  | { readonly kind: "created"; readonly runId: string }
  | { readonly kind: "existing"; readonly runId: string }
  | { readonly kind: "pending"; readonly pending: PendingStart };

interface StartRunRow {
  outcome: "created" | "existing" | "pending";
  run_id: string;
  stored_workflow_type: string | null;
  stored_input: unknown;
  pending_kind: "debounce" | "singleton" | null;
  pending_key: string | null;
  pending_fire_at: Date | null;
  pending_start_count: number | null;
}

const START_RUN_STATEMENT = `select outcome, run_id, stored_workflow_type, stored_input, pending_kind,
    pending_key, pending_fire_at, pending_start_count
  from start_run(
    $1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb, $15, $16,
    $17, $18, $19
  )`;

function isSingletonRunOpen(error: unknown): error is { readonly detail?: string } {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === SINGLETON_RUN_OPEN_SQLSTATE
  );
}

function toOutcome(
  row: StartRunRow,
  request: StartRunRequest,
  storedJson: string,
  payloadCodec: PayloadCodec,
): StartRunOutcome {
  if (row.outcome === "pending") {
    return {
      kind: "pending",
      pending: {
        runId: row.run_id,
        kind: row.pending_kind ?? "debounce",
        key: row.pending_key ?? "",
        workflowType: request.workflowType,
        fireAt: row.pending_fire_at,
        startCount: row.pending_start_count ?? 1,
      },
    };
  }
  if (row.outcome === "existing") {
    const sameRequest =
      row.stored_workflow_type === request.workflowType &&
      isDeepStrictEqual(
        payloadCodec.decode(row.stored_input),
        payloadCodec.decode(JSON.parse(storedJson)),
      );
    if (!sameRequest) {
      throw new IdempotencyKeyConflictError(request.idempotencyKey ?? "", row.run_id);
    }
    return { kind: "existing", runId: row.run_id };
  }
  return { kind: "created", runId: row.run_id };
}

/**
 * The one start path every way of starting a run goes through: the API run
 * service, the embedded `startWorkflow` and the `start_workflow` SQL
 * function. It checks the request, encodes the input with the payload codec
 * and sends one statement, `start_run`, which applies the idempotency key
 * (and its TTL), the debounce window or the singleton key, writes the run
 * with its priority, search attributes, memo and timeouts, or records the
 * start for later. On a pool the statement is its own transaction; on a
 * client it joins the caller's. Rejects with `InvalidStartPolicyError`,
 * `InvalidPriorityError`, `InvalidSearchAttributesError` or `RangeError`
 * before writing anything, with `IdempotencyKeyConflictError` for a key
 * reused with another request and with `SingletonRunOpenError` when a
 * refusing singleton start finds its key open.
 */
export async function startRun(
  db: StartRunExecutor,
  request: StartRunRequest,
  context: StartRunContext,
): Promise<StartRunOutcome> {
  if (request.workflowType.length === 0) {
    throw new RangeError("workflowType must not be empty");
  }
  validateStartPolicies(request);
  const searchAttributes =
    request.searchAttributes === undefined
      ? {}
      : validateSearchAttributes(request.searchAttributes);
  const memo = request.memo === undefined ? undefined : validateMemo(request.memo);
  const priority = validatePriority(request.priority);
  const runTimeoutMs = validateTimeoutMs("runTimeoutMs", request.runTimeoutMs);
  const executionTimeoutMs = validateTimeoutMs("executionTimeoutMs", request.executionTimeoutMs);
  const payloadCodec = context.payloadCodec ?? identityPayloadCodec;
  const codec = context.codec ?? jsonCodec;
  const storedInput = payloadCodec.encode(request.input ?? null) ?? null;
  const storedJson = JSON.stringify(storedInput);
  const started = codec.encode(
    runStartedEvent(request.workflowType, storedInput, searchAttributes, memo),
  );
  try {
    const result = await db.query<StartRunRow>(START_RUN_STATEMENT, [
      request.namespaceId,
      request.workflowType,
      storedJson,
      request.queueName,
      context.now,
      request.idempotencyKey ?? null,
      request.idempotencyTtlMs ?? null,
      request.debounce?.key ?? null,
      request.debounce?.windowMs ?? null,
      request.singleton?.key ?? null,
      request.singleton === undefined ? null : (request.singleton.whenOpen ?? "refuse"),
      priority,
      JSON.stringify(searchAttributes),
      memo === undefined ? null : JSON.stringify(memo),
      runTimeoutMs ?? null,
      executionTimeoutMs ?? null,
      started,
      CURRENT_EVENT_VERSION,
      request.traceparent ?? null,
    ]);
    const row = result.rows[0];
    if (row === undefined) {
      throw new Error("start_run returned no row");
    }
    return toOutcome(row, request, storedJson, payloadCodec);
  } catch (error) {
    if (isSingletonRunOpen(error)) {
      const openRunId =
        error.detail === undefined || error.detail === "" ? undefined : error.detail;
      throw new SingletonRunOpenError(request.singleton?.key ?? "", openRunId);
    }
    throw error;
  }
}
