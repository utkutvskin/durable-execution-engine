import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  IdempotencyKeyConflictError,
  InvalidPriorityError,
  InvalidStartPolicyError,
  SingletonRunOpenError,
  createGzipPayloadCodec,
  identityPayloadCodec,
  startWorkflow,
  withTransaction,
  type DebounceStart,
  type PayloadCodec,
  type SingletonStart,
} from "@dee/core";
import { createPendingStartFirer } from "@dee/core/internal";
import { createIsolatedDatabase, type IsolatedSchema } from "../../core/src/db/test-harness.ts";
import { IdempotencyConflictError, createRunService } from "./run-service.ts";

interface StartOptions {
  readonly workflowType?: string;
  readonly input?: unknown;
  readonly idempotencyKey?: string;
  readonly idempotencyTtlMs?: number;
  readonly debounce?: DebounceStart;
  readonly singleton?: SingletonStart;
  readonly priority?: number;
}

type Step =
  | { readonly start: StartOptions }
  | { readonly advance: number }
  | { readonly fire: true }
  | { readonly close: string };

interface Scenario {
  readonly name: string;
  readonly codec?: PayloadCodec;
  readonly steps: readonly Step[];
  readonly outcomes: readonly string[];
}

type Path = "api" | "embedded" | "sql";

interface StartAttempt {
  readonly kind: "created" | "existing" | "pending" | "error";
  readonly id?: string;
  readonly error?: string;
}

interface Snapshot {
  readonly outcomes: readonly string[];
  readonly runs: readonly unknown[];
  readonly pending: readonly unknown[];
}

const gzip = createGzipPayloadCodec();

const scenarios: readonly Scenario[] = [
  {
    name: "a plain start",
    steps: [{ start: { input: { n: 1 } } }],
    outcomes: ["created #1"],
  },
  {
    name: "a repeated idempotency key",
    steps: [
      { start: { input: { n: 1 }, idempotencyKey: "k" } },
      { start: { input: { n: 1 }, idempotencyKey: "k" } },
    ],
    outcomes: ["created #1", "existing #1"],
  },
  {
    name: "an idempotency key reused with another input or workflow type",
    steps: [
      { start: { input: { n: 1 }, idempotencyKey: "k" } },
      { start: { input: { n: 2 }, idempotencyKey: "k" } },
      { start: { workflowType: "refund", input: { n: 1 }, idempotencyKey: "k" } },
    ],
    outcomes: ["created #1", "idempotency-conflict", "idempotency-conflict"],
  },
  {
    name: "an idempotency key with a TTL",
    steps: [
      { start: { input: { n: 1 }, idempotencyKey: "k", idempotencyTtlMs: 1000 } },
      { advance: 999 },
      { start: { input: { n: 1 }, idempotencyKey: "k", idempotencyTtlMs: 1000 } },
      { advance: 1 },
      { start: { input: { n: 1 }, idempotencyKey: "k", idempotencyTtlMs: 1000 } },
    ],
    outcomes: ["created #1", "existing #1", "created #2"],
  },
  {
    name: "debounced starts in one window",
    steps: [
      { start: { input: { n: 1 }, debounce: { key: "d", windowMs: 1000 } } },
      { advance: 400 },
      { start: { input: { n: 2 }, debounce: { key: "d", windowMs: 1000 } } },
      { advance: 600 },
      { fire: true },
    ],
    outcomes: ["pending #1", "pending #1"],
  },
  {
    name: "a debounced start after its key's window came due",
    steps: [
      { start: { input: { n: 1 }, debounce: { key: "d", windowMs: 1000 } } },
      { advance: 1500 },
      { start: { input: { n: 2 }, debounce: { key: "d", windowMs: 1000 } } },
    ],
    outcomes: ["pending #1", "pending #2"],
  },
  {
    name: "a refusing singleton key",
    steps: [
      { start: { input: { n: 1 }, singleton: { key: "s" } } },
      { start: { input: { n: 2 }, singleton: { key: "s" } } },
      { close: "#1" },
      { start: { input: { n: 3 }, singleton: { key: "s" } } },
    ],
    outcomes: ["created #1", "singleton-open", "created #2"],
  },
  {
    name: "a queueing singleton key",
    steps: [
      { start: { input: { n: 1 }, singleton: { key: "s", whenOpen: "queue" } } },
      { start: { input: { n: 2 }, singleton: { key: "s", whenOpen: "queue" } } },
      { start: { input: { n: 3 }, singleton: { key: "s" } } },
      { close: "#1" },
      { fire: true },
    ],
    outcomes: ["created #1", "pending #2", "singleton-open"],
  },
  {
    name: "a priority",
    steps: [
      { start: { input: { n: 1 }, priority: 9 } },
      { start: { input: { n: 2 }, priority: -9, singleton: { key: "s" } } },
    ],
    outcomes: ["created #1", "created #2"],
  },
  {
    name: "the payload codec",
    codec: gzip,
    steps: [
      { start: { input: { card: "4111" }, idempotencyKey: "k" } },
      { start: { input: { card: "4111" }, idempotencyKey: "k" } },
      { start: { input: { card: "4222" }, idempotencyKey: "k" } },
      { start: { input: { card: "4333" }, debounce: { key: "d", windowMs: 10 } } },
      { advance: 10 },
      { fire: true },
    ],
    outcomes: ["created #1", "existing #1", "idempotency-conflict", "pending #2"],
  },
  {
    name: "malformed options",
    steps: [
      { start: { input: { n: 1 }, priority: 5000 } },
      { start: { input: { n: 1 }, debounce: { key: "d", windowMs: 10 }, singleton: { key: "d" } } },
      { start: { input: { n: 1 }, debounce: { key: "d", windowMs: 10 }, idempotencyKey: "k" } },
      { start: { input: { n: 1 }, idempotencyTtlMs: 1000 } },
      {
        start: { input: { n: 1 }, singleton: { key: "s", whenOpen: "queue" }, idempotencyKey: "k" },
      },
    ],
    outcomes: ["invalid", "invalid", "invalid", "invalid", "invalid"],
  },
];

function movableClock(): { now(): Date; advance(ms: number): void } {
  let elapsed = 0;
  const start = new Date("2026-06-01T10:00:00.000Z").getTime();
  return {
    now: () => new Date(start + elapsed),
    advance(ms: number): void {
      elapsed += ms;
    },
  };
}

function errorName(error: unknown): string {
  if (error instanceof IdempotencyConflictError || error instanceof IdempotencyKeyConflictError) {
    return "idempotency-conflict";
  }
  if (error instanceof SingletonRunOpenError) {
    return "singleton-open";
  }
  if (error instanceof InvalidStartPolicyError || error instanceof InvalidPriorityError) {
    return "invalid";
  }
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : "";
  const byCode: Record<string, string> = {
    "23505": "idempotency-conflict",
    DEE02: "singleton-open",
    "22023": "invalid",
  };
  if (typeof code === "string" && code in byCode) {
    return byCode[code] ?? "";
  }
  throw error;
}

describe("one start path", () => {
  const databases = new Map<Path, IsolatedSchema>();
  const paths: readonly Path[] = ["api", "embedded", "sql"];

  beforeAll(async () => {
    for (const path of paths) {
      databases.set(path, await createIsolatedDatabase());
    }
  });

  afterAll(async () => {
    await Promise.all([...databases.values()].map((database) => database.close()));
  });

  async function reset(database: IsolatedSchema): Promise<string> {
    await database.pool.query("truncate namespaces cascade");
    const created = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('default') returning id",
    );
    return created.rows[0]?.id ?? "";
  }

  async function sqlAttempt(
    database: IsolatedSchema,
    codec: PayloadCodec,
    options: StartOptions,
    now: Date,
    seen: ReadonlySet<string>,
  ): Promise<StartAttempt> {
    const started = await database.pool.query<{ id: string }>(
      `select start_workflow(
         workflow_type => $1, input => $2::jsonb, idempotency_key => $3,
         idempotency_ttl_ms => $4, debounce_key => $5, debounce_window_ms => $6,
         singleton_key => $7, singleton_when_open => $8, priority => $9, start_time => $10
       ) as id`,
      [
        options.workflowType ?? "order",
        JSON.stringify(codec.encode(options.input ?? null)),
        options.idempotencyKey ?? null,
        options.idempotencyTtlMs ?? null,
        options.debounce?.key ?? null,
        options.debounce?.windowMs ?? null,
        options.singleton?.key ?? null,
        options.singleton?.whenOpen ?? null,
        options.priority ?? 0,
        now,
      ],
    );
    const id = started.rows[0]?.id ?? "";
    const pending = await database.pool.query("select 1 from pending_starts where id = $1", [id]);
    if ((pending.rowCount ?? 0) > 0) {
      return { kind: "pending", id };
    }
    return { kind: seen.has(id) ? "existing" : "created", id };
  }

  async function attempt(
    path: Path,
    database: IsolatedSchema,
    namespaceId: string,
    scenario: Scenario,
    options: StartOptions,
    clock: { now(): Date },
    seen: ReadonlySet<string>,
  ): Promise<StartAttempt> {
    const codec = scenario.codec ?? identityPayloadCodec;
    const workflowType = options.workflowType ?? "order";
    try {
      if (path === "api") {
        const service = createRunService(database.pool, {
          queueName: "default",
          clock,
          payloadCodec: codec,
        });
        const result = await service.requestStart(namespaceId, { ...options, workflowType });
        if ("pending" in result) {
          return { kind: "pending", id: result.pending.runId };
        }
        return { kind: result.created ? "created" : "existing", id: result.run.runId };
      }
      if (path === "embedded") {
        const result = await withTransaction(database.pool, (client) =>
          startWorkflow(client, { ...options, workflowType, payloadCodec: codec, clock }),
        );
        if (result.pending !== undefined) {
          return { kind: "pending", id: result.runId };
        }
        return { kind: result.created ? "created" : "existing", id: result.runId };
      }
      return await sqlAttempt(database, codec, options, clock.now(), seen);
    } catch (error) {
      return { kind: "error", error: errorName(error) };
    }
  }

  async function snapshot(
    database: IsolatedSchema,
    codec: PayloadCodec,
    attempts: readonly StartAttempt[],
    labels: ReadonlyMap<string, string>,
  ): Promise<Snapshot> {
    const label = (id: string): string => labels.get(id) ?? `unlabelled ${id}`;
    const runs = await database.pool.query<{
      id: string;
      workflow_type: string;
      status: string;
      input: unknown;
      priority: number;
      idempotency_key: string | null;
      idempotency_expires_at: Date | null;
      singleton_key: string | null;
      started: unknown;
      task_reasons: unknown;
      task_priorities: unknown;
    }>(
      `select run.id, run.workflow_type, run.status, run.input, run.priority, run.idempotency_key,
              run.idempotency_expires_at, run.singleton_key,
              (select event.payload from run_events event
                where event.run_id = run.id and event.sequence_number = 1) as started,
              (select jsonb_agg(task.payload ->> 'reason') from tasks task
                where task.run_id = run.id) as task_reasons,
              (select jsonb_agg(task.priority) from tasks task
                where task.run_id = run.id) as task_priorities
       from workflow_runs run`,
    );
    const pending = await database.pool.query<{
      id: string;
      kind: string;
      start_key: string;
      input: unknown;
      fire_at: Date | null;
      start_count: number;
      options: unknown;
    }>("select id, kind, start_key, input, fire_at, start_count, options from pending_starts");
    return {
      outcomes: attempts.map((entry) =>
        entry.kind === "error" ? (entry.error ?? "") : `${entry.kind} ${label(entry.id ?? "")}`,
      ),
      runs: runs.rows
        .map((row) => ({
          ...row,
          id: label(row.id),
          input: codec.decode(row.input),
          stored: row.input,
          idempotency_expires_at: row.idempotency_expires_at?.toISOString() ?? null,
        }))
        .sort((left, right) => left.id.localeCompare(right.id)),
      pending: pending.rows
        .map((row) => ({
          ...row,
          id: label(row.id),
          input: codec.decode(row.input),
          fire_at: row.fire_at?.toISOString() ?? null,
        }))
        .sort((left, right) => left.id.localeCompare(right.id)),
    };
  }

  async function run(path: Path, scenario: Scenario): Promise<Snapshot> {
    const database = databases.get(path);
    if (database === undefined) {
      throw new Error(`no database for ${path}`);
    }
    const namespaceId = await reset(database);
    const clock = movableClock();
    const codec = scenario.codec ?? identityPayloadCodec;
    const attempts: StartAttempt[] = [];
    const labels = new Map<string, string>();
    for (const step of scenario.steps) {
      if ("start" in step) {
        const made = await attempt(
          path,
          database,
          namespaceId,
          scenario,
          step.start,
          clock,
          new Set(labels.keys()),
        );
        if (made.id !== undefined && !labels.has(made.id)) {
          labels.set(made.id, `#${String(labels.size + 1)}`);
        }
        attempts.push(made);
      } else if ("advance" in step) {
        clock.advance(step.advance);
      } else if ("fire" in step) {
        await createPendingStartFirer(database.pool, { clock }).fireDue();
      } else {
        const runId = [...labels].find(([, name]) => name === step.close)?.[0];
        await database.pool.query(
          "update workflow_runs set status = 'COMPLETED', closed_at = now() where id = $1",
          [runId],
        );
      }
    }
    return snapshot(database, codec, attempts, labels);
  }

  it.each(scenarios)(
    "gives $name the same outcome and the same rows through the api, startWorkflow and start_workflow",
    async (scenario) => {
      const api = await run("api", scenario);
      const embedded = await run("embedded", scenario);
      const sql = await run("sql", scenario);
      expect(api.outcomes).toEqual(scenario.outcomes);
      expect(embedded).toEqual(api);
      expect(sql).toEqual(api);
    },
  );
});
