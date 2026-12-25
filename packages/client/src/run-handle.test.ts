import { describe, expect, expectTypeOf, it } from "vitest";
import {
  defineQuery,
  defineSignal,
  defineUpdate,
  defineWorkflow,
  type SignalReceipt,
} from "@dee/core";
import {
  createClient,
  RunNotCompletedError,
  UpdateFailedError,
  WaitTimeoutError,
  type Client,
  type RunHandle,
} from "./index.ts";

const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";

interface OrderInput {
  readonly orderId: string;
}

interface OrderResult {
  readonly total: number;
}

const order = defineWorkflow<OrderInput, OrderResult>("order", () => Promise.resolve({ total: 0 }));
const approve = defineSignal<{ readonly by: string }>("approve");
const wake = defineSignal<undefined>("wake");
const status = defineQuery<undefined, string>("status");
const priceOf = defineQuery<{ readonly sku: string }, number>("price of");
const add = defineUpdate<string, number>("add");

interface SentRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string>>;
}

interface Answer {
  readonly status?: number;
  readonly body: unknown;
  readonly headers?: Record<string, string>;
}

interface Harness {
  readonly client: Client;
  readonly handle: RunHandle<OrderResult>;
  readonly sent: SentRequest[];
  readonly slept: number[];
}

function harness(answer: (request: SentRequest, nowMs: number) => Answer): Harness {
  let nowMs = 0;
  const sent: SentRequest[] = [];
  const slept: number[] = [];
  const client = createClient({
    baseUrl: "http://api.test/",
    apiKey: "dee_key",
    now: () => nowMs,
    sleep: (ms) => {
      slept.push(ms);
      nowMs += ms;
      return Promise.resolve();
    },
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const request: SentRequest = {
        method: init?.method ?? "GET",
        path: `${url.pathname}${url.search}`,
        body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
      };
      sent.push(request);
      const reply = answer(request, nowMs);
      return Promise.resolve(
        new Response(JSON.stringify(reply.body), {
          status: reply.status ?? 200,
          headers: reply.headers ?? {},
        }),
      );
    },
  });
  return { client, handle: client.handle(order, FIRST), sent, slept };
}

function run(state: Record<string, unknown> = {}): Answer {
  return { body: { runId: FIRST, status: "RUNNING", result: null, error: null, ...state } };
}

function refusal(code: string, httpStatus: number, headers: Record<string, string> = {}): Answer {
  return { status: httpStatus, headers, body: { error: { code, message: `refused: ${code}` } } };
}

function caught(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => error,
  );
}

describe("client.start", () => {
  it("sends the workflow type, the input and the options", async () => {
    const { client, sent } = harness(() => ({ status: 201, body: { run: { runId: FIRST } } }));

    const handle = await client.start(
      order,
      { orderId: "o-1" },
      { idempotencyKey: "k-1", runTimeoutMs: 5000, searchAttributes: { customer: "ada" } },
    );

    expect(handle.runId).toBe(FIRST);
    expect(handle.workflowType).toBe("order");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      method: "POST",
      path: "/v1/runs",
      body: {
        workflowType: "order",
        input: { orderId: "o-1" },
        runTimeoutMs: 5000,
        searchAttributes: { customer: "ada" },
      },
      headers: { authorization: "Bearer dee_key", "idempotency-key": "k-1" },
    });
  });

  it("types the input and every handle method from the definitions", () => {
    const start = (client: Client) => client.start(order, { orderId: "o-1" });
    expectTypeOf(start).returns.resolves.toEqualTypeOf<RunHandle<OrderResult>>();

    const misuse = (client: Client, handle: RunHandle<OrderResult>): unknown[] => [
      // @ts-expect-error the input of the order workflow has an orderId
      client.start(order, { order: "o-1" }),
      // @ts-expect-error the order workflow needs an input
      client.start(order),
      // @ts-expect-error the approve payload has a by
      handle.signal(approve, { from: "ada" }),
      // @ts-expect-error the approve signal needs a payload
      handle.signal(approve),
      // @ts-expect-error the price query needs a sku
      handle.query(priceOf),
      // @ts-expect-error the add update takes a string
      handle.update(add, 1),
    ];
    expect(misuse).toBeTypeOf("function");

    const result = (handle: RunHandle<OrderResult>) => handle.result();
    const wakeUp = (handle: RunHandle<OrderResult>) => handle.signal(wake);
    const answer = (handle: RunHandle<OrderResult>) => handle.query(status);
    const price = (handle: RunHandle<OrderResult>) => handle.query(priceOf, { sku: "a" });
    const count = (handle: RunHandle<OrderResult>) => handle.update(add, "a", { updateId: "u-1" });
    expectTypeOf(result).returns.resolves.toEqualTypeOf<OrderResult>();
    expectTypeOf(wakeUp).returns.resolves.toEqualTypeOf<SignalReceipt>();
    expectTypeOf(answer).returns.resolves.toEqualTypeOf<string>();
    expectTypeOf(price).returns.resolves.toEqualTypeOf<number>();
    expectTypeOf(count).returns.resolves.toEqualTypeOf<number>();
  });
});

describe("handle.result", () => {
  it("asks less and less often until the run completed", async () => {
    const { handle, slept } = harness((_request, nowMs) =>
      nowMs < 1000 ? run() : run({ status: "COMPLETED", result: { total: 7 } }),
    );

    expect(await handle.result({ maxPollMs: 300 })).toEqual({ total: 7 });
    expect(slept).toEqual([50, 100, 200, 300, 300, 300]);
  });

  it("waits for the last run of a chain that continued as new", async () => {
    const { handle, sent } = harness((request) =>
      request.path.endsWith(FIRST)
        ? run({ status: "CONTINUED_AS_NEW", continuedAsRunId: SECOND })
        : run({ runId: SECOND, status: "COMPLETED", result: { total: 2 } }),
    );

    expect(await handle.result()).toEqual({ total: 2 });
    expect(handle.runId).toBe(FIRST);
    expect(sent.map((request) => request.path)).toEqual([
      `/v1/runs/${FIRST}`,
      `/v1/runs/${SECOND}`,
    ]);
  });

  it("rejects with the status and the recorded error of a run that did not complete", async () => {
    const failed = harness(() =>
      run({ status: "FAILED", error: { name: "CardError", message: "declined" } }),
    );
    const cancelled = harness(() => run({ status: "CANCELLED" }));

    const error = await caught(failed.handle.result());
    expect(error).toBeInstanceOf(RunNotCompletedError);
    expect(error).toMatchObject({
      runId: FIRST,
      status: "FAILED",
      failure: { name: "CardError", message: "declined" },
    });
    expect((error as Error).message).toBe(`run ${FIRST} ended FAILED: CardError: declined`);
    expect(await caught(cancelled.handle.result())).toMatchObject({
      status: "CANCELLED",
      failure: undefined,
    });
  });

  it("gives up after its timeout without sleeping past it", async () => {
    const { handle, slept } = harness(() => run());

    const error = await caught(handle.result({ timeoutMs: 120 }));

    expect(error).toBeInstanceOf(WaitTimeoutError);
    expect(slept).toEqual([50, 70]);
  });

  it("waits out a rate limit and passes on every other refusal", async () => {
    const limited = harness((_request, nowMs) =>
      nowMs < 3000
        ? refusal("rate_limited", 429, { "retry-after": "3" })
        : run({ status: "COMPLETED", result: { total: 1 } }),
    );
    const unknown = harness(() => refusal("not_found", 404));

    expect(await limited.handle.result()).toEqual({ total: 1 });
    expect(limited.slept).toEqual([3000]);
    expect(await caught(unknown.handle.result())).toMatchObject({ status: 404, code: "not_found" });
  });

  it("has the api decode a result its payload codec encoded", async () => {
    const envelope = { $dee_codec: "gzip", data: "abc" };
    const { handle, sent } = harness((request) =>
      request.path === "/v1/codec/decode"
        ? { body: { payloads: [{ total: 9 }] } }
        : run({ status: "COMPLETED", result: envelope }),
    );

    expect(await handle.result()).toEqual({ total: 9 });
    expect(sent.at(-1)?.body).toEqual({ payloads: [envelope] });
  });
});

describe("handle.update", () => {
  it("asks again with the same update id while the update is only accepted", async () => {
    let posts = 0;
    const { handle, sent } = harness((request) => {
      if (request.method === "GET") {
        return run();
      }
      posts += 1;
      return posts < 3
        ? { status: 202, body: { status: "accepted" } }
        : { body: { status: "completed", result: 3 } };
    });

    expect(await handle.update(add, "book")).toBe(3);

    const updates = sent.filter((request) => request.method === "POST");
    expect(updates).toHaveLength(3);
    const ids = updates.map((request) => (request.body as { updateId: string }).updateId);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(updates[0]).toMatchObject({
      path: `/v1/runs/${FIRST}/updates/add`,
      body: { argument: "book", waitMs: 10_000 },
    });
  });

  it("rejects with what the handler threw", async () => {
    const { handle } = harness(() => ({
      body: { status: "failed", error: { name: "StockError", message: "sold out" } },
    }));

    const error = await caught(handle.update(add, "book", { updateId: "u-1" }));

    expect(error).toBeInstanceOf(UpdateFailedError);
    expect(error).toMatchObject({
      updateName: "add",
      updateId: "u-1",
      failure: { name: "StockError", message: "sold out" },
    });
  });

  it("ends when the run closed before the handler finished", async () => {
    const { handle, sent } = harness((request) =>
      request.method === "GET"
        ? run({ status: "CANCELLED" })
        : { status: 202, body: { status: "accepted" } },
    );

    expect(await caught(handle.update(add, "book"))).toMatchObject({
      name: "UpdateFailedError",
      failure: { name: "RunClosedError" },
    });
    expect(sent.map((request) => request.method)).toEqual(["POST", "GET", "POST"]);
  });

  it("goes to the next run of the chain when the addressed one is closed", async () => {
    const { handle, sent } = harness((request) => {
      if (request.method === "GET") {
        return request.path.endsWith(FIRST)
          ? run({ status: "CONTINUED_AS_NEW", continuedAsRunId: SECOND })
          : run({ runId: SECOND });
      }
      return request.path.includes(FIRST)
        ? refusal("run_closed", 409)
        : { body: { status: "completed", result: 1 } };
    });

    expect(await handle.update(add, "book", { updateId: "u-1" })).toBe(1);
    expect(sent.at(-1)?.path).toBe(`/v1/runs/${SECOND}/updates/add`);
  });

  it("passes on the refusal of a run that closed for good", async () => {
    const { handle } = harness((request) =>
      request.method === "GET" ? run({ status: "COMPLETED" }) : refusal("run_closed", 409),
    );

    expect(await caught(handle.update(add, "book"))).toMatchObject({ code: "run_closed" });
    expect(await caught(handle.cancel())).toMatchObject({ code: "run_closed" });
  });

  it("gives up after its timeout and names the update id to retry with", async () => {
    const { handle } = harness((request) =>
      request.method === "GET" ? run() : { status: 202, body: { status: "accepted" } },
    );

    const error = await caught(handle.update(add, "book", { updateId: "u-9", timeoutMs: 0 }));

    expect(error).toBeInstanceOf(WaitTimeoutError);
    expect((error as Error).message).toContain("u-9");
  });

  it("waits out a rate limit only once the update was accepted", async () => {
    const answers: Answer[] = [
      { status: 202, body: { status: "accepted" } },
      run(),
      refusal("rate_limited", 429, { "retry-after": "2" }),
      { body: { status: "completed", result: 5 } },
    ];
    const accepted = harness(() => answers.shift() ?? run());
    const refused = harness(() => refusal("rate_limited", 429));

    expect(await accepted.handle.update(add, "book")).toBe(5);
    expect(accepted.slept).toEqual([2000]);
    expect(await caught(refused.handle.update(add, "book"))).toMatchObject({ status: 429 });
  });
});

describe("handle.signal and handle.query", () => {
  it("sends a payload and a signal id, and neither when there is none", async () => {
    const receipt = { runId: FIRST, sequenceNumber: 2, duplicate: false };
    const { handle, sent } = harness(() => ({ body: receipt }));

    expect(await handle.signal(approve, { by: "ada" }, { signalId: "s-1" })).toEqual(receipt);
    await handle.signal(wake);

    expect(sent.map((request) => request.body)).toEqual([
      { name: "approve", payload: { by: "ada" }, signalId: "s-1" },
      { name: "wake" },
    ]);
  });

  it("asks the current run of the chain with an encoded name and argument", async () => {
    const { handle, sent } = harness((request) => {
      if (request.path.includes("/queries/")) {
        return { body: { result: 12 } };
      }
      return request.path.endsWith(FIRST)
        ? run({ status: "CONTINUED_AS_NEW", continuedAsRunId: SECOND })
        : run({ runId: SECOND });
    });

    expect(await handle.query(priceOf, { sku: "a&b" })).toBe(12);
    expect(sent.at(-1)?.path).toBe(
      `/v1/runs/${SECOND}/queries/price%20of?argument=${encodeURIComponent('{"sku":"a&b"}')}`,
    );
  });
});
