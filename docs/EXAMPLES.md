# Examples

Two complete applications with a demo live under `examples/`, the payment saga and the ETL pipeline. Each is a workspace package that exports `workflows`, `steps` and a `demo`, so `wf dev --example <name>` can run it and `wf example <name>` can play its story. Both keep their external system (a payment provider, a warehouse) in memory so they run anywhere; the steps talk to a small interface, and a real provider would implement the same interface.

Run one end to end with a single command:

```sh
pnpm run example:payment       # or: npx wf example payment-saga
pnpm run example:etl           # or: npx wf example etl-pipeline
npx wf example all
```

The demos drive their runs with `createClient` of `@dee/client`, so they are also examples of a program that uses the engine from outside: a typed start, `result()`, a signal sent through its definition, a cancellation, and handles of runs a schedule started (`docs/CLIENT.md`).

`wf example` makes sure Postgres answers, migrates, starts the api and a worker in the process, plays the scenarios through the http api and prints one line per claim. It exits 0 when every claim held. The examples' own tests run with `pnpm run test:examples` and in the `examples` job of CI, which also runs both commands.

## Payment saga (`examples/payment-saga`)

The workflow `payment-saga` takes `{ orderId, customerId, amountCents, approvalTimeoutMs? }`.

1. `payments.reserve` puts a hold on the card. The gateway call is idempotent per order.
2. A compensation is registered: if the run is cancelled from here on, `payments.release` lifts the hold.
3. An order of 1,000.00 or more waits for a signal named `approval` (`{ "approved": true }`) or for the timeout, whichever comes first (`ctx.select` over `ctx.waitForSignal` and `ctx.sleep`). A refusal or a timeout releases the hold and ends the run `compensated`.
4. `payments.capture` turns the hold into a charge. It retries a provider timeout with a backoff; a `CardDeclinedError` is not retried and sends the run down the compensation path.
5. `payments.send-receipt` finishes the run `captured`.

The demo plays five orders: a plain payment, an approval by signal, a declined card, a provider timeout that is retried, and a cancellation while waiting for approval. Each is checked against the run and against what the gateway recorded.

## ETL pipeline (`examples/etl-pipeline`)

The workflow `etl-pipeline` takes `{ day?, batchSize?, concurrency? }`; `day` defaults to the day of `ctx.now()`.

1. `etl.list-partitions` returns the source partitions of the day.
2. One child workflow `etl-partition` per partition runs with bounded parallelism (`ctx.all` with `concurrency`, default 2). Each child extracts the partition (`etl.extract`, retried on a flaky source), transforms it (invalid rows are rejected) and loads it in batches (`etl.load`, an upsert by row id).
3. `etl.summarize` writes the day's summary.

Because the load is an upsert, a retried step or a repeated day leaves the destination unchanged. `scheduleNightlyEtl` creates the cron schedule `0 2 * * *` with an empty input; every scheduled run therefore processes the day of its own start. The demo processes a day, shows the retried partition, repeats the day, and backfills the schedule over three past nights with `ScheduleManager.backfill`.

## Writing your own

Copy the shape of an example: pure workflow functions that only use `ctx`, steps named by their definition (`ctx.step(captureFunds, input)`, see `docs/CONCEPTS.md`), step handlers that wrap side effects behind an interface and are safe to run twice, and an `index.ts` that exports `workflows` and `steps`. Run it with `npx wf dev --module path/to/index.ts`.

## Outbox (`examples/outbox`)

The workflow `outbox.fulfil-order` takes `{ orderId }`, reserves stock and sends a confirmation, each as a step. What the example shows is how it starts: `placeOrder` inserts the order, starts the run with `startWorkflow` and inserts the order lines in one transaction, so an order that fails half way leaves no run behind, and `installOrderTrigger` starts the same workflow from a trigger through the SQL function `start_workflow`. The engine tables live in a schema of their own next to the application's tables. It has no `demo`: it is a library pattern, not a story to play, and its test (`pnpm exec vitest run examples/outbox`) is the proof. `docs/EMBEDDING.md` explains the mechanism.

## Agent loop (`examples/agent-loop`)

The workflow `agent-loop` takes `{ conversationId, request, maxTurns? }` and runs the tool loop of a language model: ask the model, run the tool it wants, give it the output, until it answers or has used its turns (10 by default).

1. `agent.ask-model` sends the whole conversation to the model. The answer is recorded, so a crash does not pay for it twice. A failed call is retried with a backoff.
2. `lookup_order` runs at once. `issue_refund` is in `TOOLS_WITH_APPROVAL`, so the run waits for the signal `decision` (`{ "callId", "approved", "reason"? }`). It waits as long as the person takes and holds no worker. A decision about any call but the pending one is ignored, so a late click cannot approve the next refund.
3. `agent.run-tool` runs the call with its `callId` as idempotency key. A refusal goes back to the model as the outcome of the call.

The update `instruct` adds a user message to a running conversation, which the model reads on its next turn; an empty one is rejected and leaves no trace. The query `progress` answers with the conversation and the pending call, which is what an approval page shows.

The model is a fake with fixed rules (`createScriptedModel`), so no API key is needed; a real provider implements the one method of `Model`. Start `npx wf dev --module examples/agent-loop/src/index.ts` and, in a second terminal:

```sh
npx wf run start agent-loop --input '{"conversationId":"c-1","request":"please refund order-1"}'
npx wf run query <runId> progress
npx wf run update <runId> instruct --argument '"refund half of it"'
npx wf run signal <runId> decision --payload '{"callId":"c-1:2","approved":false,"reason":"too much"}'
npx wf run signal <runId> decision --payload '{"callId":"c-1:3","approved":true}'
npx wf run describe <runId>
```

## Express (`examples/express`)

An Express app and an engine in one process, on one database. No route calls the engine's HTTP API: the app writes through its own transaction.

- `POST /orders` (`{ "id", "customer" }`) inserts the order and starts `shop.fulfil-order` with `startWorkflow` in one transaction. A request that fails half way leaves neither an order nor a run, and an id that exists already answers 409.
- `POST /orders/:id/payment` (`{ "paymentId" }`) marks the order as paid and signals the run with `signalWorkflow` in one transaction. A webhook that is delivered twice signals once.
- `GET /orders/:id` reads the order. The step `shop.ship-order` sets it to `shipped`.

Run it against the database of `DATABASE_URL` (port 3000, or `PORT`):

```sh
pnpm --filter @dee/example-express run start
curl -X POST localhost:3000/orders -H 'content-type: application/json' -d '{"id":"o-1","customer":"ada"}'
curl -X POST localhost:3000/orders/o-1/payment -H 'content-type: application/json' -d '{"paymentId":"p-1"}'
curl localhost:3000/orders/o-1
```

The engine tables go into the schema `shop_engine`, the app's table `shop_orders` into the default one. Neither this example nor the agent loop is published or part of `wf example`; their tests run with `pnpm run test:examples`.
