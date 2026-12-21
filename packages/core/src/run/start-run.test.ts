import { randomBytes } from "node:crypto";
import type { QueryResult, QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEncryptionCodec, createGzipPayloadCodec } from "../codec/payload-codec.ts";
import { createIsolatedDatabase, type IsolatedSchema } from "../db/test-harness.ts";
import { withTransaction } from "../db/transaction.ts";
import { InvalidPriorityError } from "./priority.ts";
import { InvalidStartPolicyError, SingletonRunOpenError } from "./start-policies.ts";
import {
  IdempotencyKeyConflictError,
  findStartedRun,
  startRun,
  type StartRunExecutor,
  type StartRunRequest,
} from "./start-run.ts";

const NOW = new Date("2026-04-01T08:00:00.000Z");

describe("startRun", () => {
  let database: IsolatedSchema;
  let namespaceId: string;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    const result = await database.pool.query<{ id: string }>(
      "insert into namespaces (name) values ('start-run') returning id",
    );
    namespaceId = result.rows[0]?.id ?? "";
  });

  afterAll(async () => {
    await database.close();
  });

  function request(overrides: Partial<StartRunRequest>): StartRunRequest {
    return { namespaceId, workflowType: "order", input: { n: 1 }, queueName: "q", ...overrides };
  }

  function counting(): { executor: StartRunExecutor; statements: string[] } {
    const statements: string[] = [];
    return {
      statements,
      executor: {
        query<Row extends QueryResultRow>(
          text: string,
          values: unknown[],
        ): Promise<QueryResult<Row>> {
          statements.push(text);
          return database.pool.query<Row>(text, values);
        },
      },
    };
  }

  it("writes a run with its priority, search attributes, memo and timeouts in one statement", async () => {
    const { executor, statements } = counting();
    const outcome = await startRun(
      executor,
      request({
        workflowType: "one-statement",
        priority: 7,
        searchAttributes: { customerId: "c-1" },
        memo: { note: "first" },
        runTimeoutMs: 60_000,
        executionTimeoutMs: 120_000,
      }),
      { now: NOW },
    );
    expect(statements).toHaveLength(1);
    expect(outcome.kind).toBe("created");
    const runId = outcome.kind === "created" ? outcome.runId : "";
    const run = await database.pool.query<{
      priority: number;
      search_attributes: unknown;
      memo: unknown;
      run_timeout_ms: string;
    }>(
      "select priority, search_attributes, memo, run_timeout_ms from workflow_runs where id = $1",
      [runId],
    );
    expect(run.rows[0]).toEqual({
      priority: 7,
      search_attributes: { customerId: "c-1" },
      memo: { note: "first" },
      run_timeout_ms: "60000",
    });
    const timers = await database.pool.query<{ timer_id: string }>(
      "select timer_id from timers where run_id = $1 order by timer_id",
      [runId],
    );
    expect(timers.rows.map((row) => row.timer_id)).toEqual(["execution-timeout", "run-timeout"]);
    const tasks = await database.pool.query<{ priority: number; queue_name: string }>(
      "select priority, queue_name from tasks where run_id = $1",
      [runId],
    );
    expect(tasks.rows).toEqual([{ priority: 7, queue_name: "q" }]);
  });

  it("stores the input as the payload codec encodes it, in the run and its run_started event", async () => {
    const payloadCodec = createGzipPayloadCodec();
    const outcome = await startRun(
      database.pool,
      request({ workflowType: "gzip", input: { secret: "x".repeat(200) } }),
      { now: NOW, payloadCodec },
    );
    const runId = outcome.kind === "created" ? outcome.runId : "";
    const stored = await database.pool.query<{ input: unknown; payload: { input: unknown } }>(
      `select run.input, event.payload from workflow_runs run
       join run_events event on event.run_id = run.id and event.sequence_number = 1
       where run.id = $1`,
      [runId],
    );
    const row = stored.rows[0];
    expect(row?.input).toEqual(payloadCodec.encode({ secret: "x".repeat(200) }));
    expect(row?.payload.input).toEqual(row?.input);
    expect(payloadCodec.decode(row?.input)).toEqual({ secret: "x".repeat(200) });
  });

  it("returns the earlier run for a repeated key even when the codec encrypts the input differently each time", async () => {
    const payloadCodec = createEncryptionCodec({
      keys: [{ id: "k1", key: randomBytes(32) }],
      activeKeyId: "k1",
    });
    const start = (input: unknown, workflowType = "encrypted") =>
      startRun(database.pool, request({ workflowType, input, idempotencyKey: "enc-1" }), {
        now: NOW,
        payloadCodec,
      });
    const first = await start({ card: "4111" });
    const again = await start({ card: "4111" });
    expect(first.kind).toBe("created");
    expect(again).toEqual({
      kind: "existing",
      runId: first.kind === "created" ? first.runId : "",
    });
    await expect(start({ card: "4222" })).rejects.toBeInstanceOf(IdempotencyKeyConflictError);
    await expect(start({ card: "4111" }, "refund")).rejects.toBeInstanceOf(
      IdempotencyKeyConflictError,
    );
  });

  it("refuses a singleton start while a run of its key is open and names that run", async () => {
    const singleton = { key: "nightly-report" };
    const first = await startRun(database.pool, request({ workflowType: "single", singleton }), {
      now: NOW,
    });
    const openRunId = first.kind === "created" ? first.runId : "";
    const refused = await startRun(database.pool, request({ workflowType: "single", singleton }), {
      now: NOW,
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SingletonRunOpenError);
    expect(refused).toMatchObject({ key: "nightly-report", runId: openRunId });
  });

  it("rejects a malformed request without sending a statement", async () => {
    const { executor, statements } = counting();
    await expect(startRun(executor, request({ workflowType: "" }), { now: NOW })).rejects.toThrow(
      RangeError,
    );
    await expect(startRun(executor, request({ priority: 5000 }), { now: NOW })).rejects.toThrow(
      InvalidPriorityError,
    );
    await expect(
      startRun(
        executor,
        request({ debounce: { key: "k", windowMs: 10 }, singleton: { key: "k" } }),
        { now: NOW },
      ),
    ).rejects.toThrow(InvalidStartPolicyError);
    await expect(startRun(executor, request({ runTimeoutMs: -1 }), { now: NOW })).rejects.toThrow(
      RangeError,
    );
    expect(statements).toEqual([]);
  });

  it("writes nothing when the caller's transaction rolls back", async () => {
    const rolledBack = new Error("roll back");
    await expect(
      withTransaction(database.pool, async (client) => {
        await startRun(client, request({ workflowType: "rolled-back" }), { now: NOW });
        await startRun(
          client,
          request({ workflowType: "rolled-back", debounce: { key: "d", windowMs: 1000 } }),
          { now: NOW },
        );
        throw rolledBack;
      }),
    ).rejects.toBe(rolledBack);
    const left = await database.pool.query(
      `select 1 from workflow_runs where workflow_type = 'rolled-back'
       union all select 1 from pending_starts where workflow_type = 'rolled-back'`,
    );
    expect(left.rowCount).toBe(0);
  });

  it("finds the run a live idempotency key maps to without writing, and none after its TTL", async () => {
    const keyed = request({
      workflowType: "lookup",
      idempotencyKey: "look-1",
      idempotencyTtlMs: 1000,
    });
    expect(await findStartedRun(database.pool, keyed, { now: NOW })).toBeUndefined();
    const first = await startRun(database.pool, keyed, { now: NOW });
    const { executor, statements } = counting();
    expect(await findStartedRun(executor, keyed, { now: NOW })).toEqual({
      kind: "existing",
      runId: first.kind === "created" ? first.runId : "",
    });
    expect(statements.every((text) => text.trimStart().startsWith("select"))).toBe(true);
    await expect(
      findStartedRun(database.pool, { ...keyed, input: { n: 2 } }, { now: NOW }),
    ).rejects.toBeInstanceOf(IdempotencyKeyConflictError);
    const later = new Date(NOW.getTime() + 1000);
    expect(await findStartedRun(database.pool, keyed, { now: later })).toBeUndefined();
    expect(await findStartedRun(database.pool, request({}), { now: NOW })).toBeUndefined();
  });
});
