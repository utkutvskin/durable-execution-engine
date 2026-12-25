import { afterEach, describe, expect, it } from "vitest";
import type { WorkflowModule } from "@dee/cli";
import { createClient, type Client } from "@dee/client";
import { createShiftableClock } from "../../../packages/worker/src/chaos/world.ts";
import {
  startTestEnvironment,
  type TestEnvironment,
} from "../../../packages/cli/src/test-support.ts";
import { createInMemoryGateway, type InMemoryGateway } from "./gateway.ts";
import { demo, gateway as demoGateway, steps as demoSteps } from "./index.ts";
import { createPaymentSteps } from "./steps.ts";
import {
  APPROVAL_THRESHOLD_CENTS,
  approval,
  paymentSaga,
  type PaymentInput,
  type PaymentResult,
} from "./workflow.ts";

describe("payment saga", () => {
  let current: TestEnvironment | undefined;

  afterEach(async () => {
    await current?.close();
    current = undefined;
  });

  async function boot(
    gateway: InMemoryGateway,
    clock = createShiftableClock(),
  ): Promise<TestEnvironment> {
    const module: WorkflowModule = {
      workflows: [paymentSaga],
      steps: createPaymentSteps(gateway),
    };
    current = await startTestEnvironment(module, { clock });
    return current;
  }

  function clientOf({ environment }: TestEnvironment): Client {
    return createClient({ baseUrl: environment.url, apiKey: environment.apiKey });
  }

  function order(overrides: Partial<PaymentInput> = {}): PaymentInput {
    return { orderId: "o-1", customerId: "c-1", amountCents: 1_000, ...overrides };
  }

  it("reserves, captures and sends a receipt for a small order", async () => {
    const gateway = createInMemoryGateway();
    const run = await clientOf(await boot(gateway)).start(paymentSaga, order());
    expect(await run.result()).toEqual({
      status: "captured",
      reservationId: "res-o-1",
      captureId: "cap-res-o-1",
      receiptId: "rcpt-o-1",
    } satisfies PaymentResult);
    expect(gateway.reservations().get("res-o-1")).toBe("CAPTURED");
  });

  it("waits for an approval before charging a large order", async () => {
    const gateway = createInMemoryGateway();
    const client = clientOf(await boot(gateway));
    const run = await client.start(paymentSaga, order({ amountCents: APPROVAL_THRESHOLD_CENTS }));
    for (let round = 0; round < 100; round += 1) {
      if (gateway.reservations().get("res-o-1") === "HELD") {
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    expect((await run.describe()).status).toBe("RUNNING");
    expect(gateway.captureCalls().size).toBe(0);
    await run.signal(approval, { approved: true });
    expect((await run.result()).status).toBe("captured");
  });

  it("releases the hold when the approval is refused", async () => {
    const gateway = createInMemoryGateway();
    const client = clientOf(await boot(gateway));
    const run = await client.start(paymentSaga, order({ amountCents: APPROVAL_THRESHOLD_CENTS }));
    await run.signal(approval, { approved: false });
    expect(await run.result()).toMatchObject({ status: "compensated", reason: "approval refused" });
    expect(gateway.reservations().get("res-o-1")).toBe("RELEASED");
    expect(gateway.captureCalls().size).toBe(0);
  });

  it("releases the hold when nobody approves before the timeout", async () => {
    const gateway = createInMemoryGateway();
    const clock = createShiftableClock();
    const test = await boot(gateway, clock);
    const client = clientOf(test);
    const run = await client.start(
      paymentSaga,
      order({ amountCents: APPROVAL_THRESHOLD_CENTS, approvalTimeoutMs: 3_600_000 }),
    );
    for (let round = 0; round < 100; round += 1) {
      if (gateway.reservations().get("res-o-1") === "HELD") {
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    for (let round = 0; round < 200; round += 1) {
      const history = await test.environment.client.history(run.runId);
      if (history.some((item) => item.event.type === "timer_started")) {
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    clock.shift(3_600_001);
    expect(await run.result()).toMatchObject({
      status: "compensated",
      reason: "approval timed out",
    });
    expect(gateway.reservations().get("res-o-1")).toBe("RELEASED");
  });

  it("does not retry a declined card and compensates at once", async () => {
    const gateway = createInMemoryGateway({ declineCustomers: ["c-1"] });
    const run = await clientOf(await boot(gateway)).start(paymentSaga, order());
    expect(await run.result()).toMatchObject({
      status: "compensated",
      reason: expect.stringContaining("declined") as string,
    });
    expect(gateway.captureCalls().get("res-o-1")).toBe(1);
    expect(gateway.reservations().get("res-o-1")).toBe("RELEASED");
  });

  it("retries a transient provider failure and still captures once", async () => {
    const gateway = createInMemoryGateway({ failFirstCaptures: ["c-1"] });
    const clock = createShiftableClock();
    const test = await boot(gateway, clock);
    const client = clientOf(test);
    const run = await client.start(paymentSaga, order());
    for (let round = 0; round < 300; round += 1) {
      clock.shift(200);
      if ((await run.describe()).status !== "RUNNING") {
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    expect((await run.result()).status).toBe("captured");
    expect(gateway.captureCalls().get("res-o-1")).toBe(2);
    expect(gateway.reservations().get("res-o-1")).toBe("CAPTURED");
  });

  it("releases the hold of a run that is cancelled while it waits", async () => {
    const gateway = createInMemoryGateway();
    const client = clientOf(await boot(gateway));
    const run = await client.start(paymentSaga, order({ amountCents: APPROVAL_THRESHOLD_CENTS }));
    for (let round = 0; round < 100; round += 1) {
      if (gateway.reservations().get("res-o-1") === "HELD") {
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    await run.cancel("customer changed their mind");
    await expect(run.result()).rejects.toMatchObject({ status: "CANCELLED" });
    expect(gateway.reservations().get("res-o-1")).toBe("RELEASED");
  });

  it("plays the whole demo story with every claim holding", async () => {
    current = await startTestEnvironment({ workflows: [paymentSaga], steps: demoSteps });
    const lines: string[] = [];
    const report = await demo.run({
      api: { baseUrl: current.environment.url, apiKey: current.environment.apiKey },
      client: current.environment.client,
      schedules: current.environment.schedules,
      namespaceId: current.environment.namespaceId,
      log: (line) => lines.push(line),
    });
    expect(report).toEqual({ ok: true });
    expect(lines.filter((line) => line.includes("bad"))).toEqual([]);
    expect([...demoGateway.reservations().values()]).not.toContain("HELD");
  }, 30_000);
});
