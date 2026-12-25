# Client

`@dee/client` starts runs over the HTTP API and talks to them through typed handles. The types come from the definitions the workflow itself uses, so an input, a signal payload, a query answer or an update result of the wrong type does not compile. It imports nothing of the engine at run time, needs only `fetch` and works from any process that can reach the API.

To start a run inside your own database transaction, use the functions of `docs/EMBEDDING.md` instead.

## Definitions both sides share

Declare the signals, queries and updates of a workflow at module level and export them next to the workflow:

```ts
import { defineQuery, defineSignal, defineUpdate, defineWorkflow } from "@dee/core";

export const add = defineUpdate<string, number>("add");
export const items = defineQuery<undefined, readonly string[]>("items");
export const checkout = defineSignal<{ readonly by: string }>("checkout");

export const cart = defineWorkflow("cart", async (ctx, input: { readonly owner: string }) => {
  const skus: string[] = [];
  ctx.setQueryHandler(items, () => [...skus]);
  ctx.setUpdateHandler(add, {
    validate: (sku) => {
      if (skus.includes(sku)) throw new Error(`${sku} is in the cart already`);
    },
    handler: (sku) => skus.push(sku),
  });
  const { by } = await ctx.waitForSignal(checkout);
  return { owner: input.owner, skus, by };
});
```

`defineUpdate(name)` without a handler names an update for both sides; the workflow gives the handler with `ctx.setUpdateHandler(update, { validate, handler })`, where it can close over the state of the run.

## Starting a run and using its handle

```ts
import { createClient } from "@dee/client";
import { add, cart, checkout, items } from "./cart.ts";

const client = createClient({
  baseUrl: "http://127.0.0.1:8080",
  apiKey: process.env["WF_API_KEY"] ?? "",
});

const run = await client.start(cart, { owner: "ada" }, { idempotencyKey: "cart-ada" });
await run.update(add, "book");
await run.query(items);
await run.signal(checkout, { by: "ada" });
const { skus } = await run.result();
```

`client.start(workflow, input, options)` takes `idempotencyKey`, `idempotencyTtlMs`, `runTimeoutMs`, `executionTimeoutMs`, `searchAttributes` and `memo`. `client.handle(workflow, runId)` gives the handle of a run that was started before, by any process, without a request.

| Method                                  | What it does                                                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `result({ timeoutMs, maxPollMs })`      | Waits for the run to close and resolves with what the workflow returned. Without `timeoutMs` it waits as long as the run is open.                 |
| `signal(signal, payload, { signalId })` | Records a signal. A repeated `signalId` is not recorded again.                                                                                    |
| `query(query, argument)`                | Answers from the run's current state and writes nothing.                                                                                          |
| `update(update, argument, options)`     | Runs a validated write in the workflow and resolves with its result. `options` are `updateId`, which makes a repeated call safe, and `timeoutMs`. |
| `cancel(reason)`                        | Requests cancellation; compensations still run.                                                                                                   |
| `describe()`                            | The run as `GET /v1/runs/{runId}` describes it.                                                                                                   |

A handle follows a workflow that continues as new: every method acts on the current run of the chain, and `result()` is that of the last one. `runId` stays the id the handle was made with.

## Errors

- `RunNotCompletedError` from `result()`: the run ended `FAILED`, `CANCELLED`, `TERMINATED` or `TIMED_OUT`. `status` says which and `failure` holds the recorded error.
- `UpdateFailedError` from `update()`: the update was accepted and its handler threw, or the run closed first (`failure.name` is `RunClosedError`).
- `WaitTimeoutError` when `timeoutMs` passed. The run or update goes on: call `result()` again, or `update()` with the same `updateId`.
- `ApiError` for everything the API refuses, with its `status` and `code`: an update the validator rejected is `update_rejected`, a signal to a closed run `run_closed`.

## What to know

- Values travel as JSON. A `Date` in a result arrives as a string, and a workflow that returns nothing has the result `null`.
- `query()` and `update()` replay the workflow in the API process, so `wf serve` needs `--module` (`docs/API.md`). `start()`, `signal()` and `result()` do not.
- `result()` polls: first after 50 ms, then less often, down to one request per `maxPollMs` (default 1,000). It waits out a 429 for the `Retry-After` the API gave; any other failed request rejects.
- With a payload codec on the server, `result()` has the API decode an encoded result, and the API masks the fields of `WF_MASK_FIELDS` in what it decodes.
- The key needs the `operate` scope to start and change runs. A `read` key can use `result()`, `query()` and `describe()`.
