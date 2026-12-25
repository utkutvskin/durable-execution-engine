import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createResultRecorder } from "@dee/core/internal";
import { createIsolatedDatabase, type IsolatedSchema } from "../../core/src/db/test-harness.ts";
import { createApiServer } from "./server.ts";
import { issueTestKey } from "./test-keys.ts";

describe("describing a run that continued as new", () => {
  let database: IsolatedSchema;
  let baseUrl: string;
  let key: string;
  let otherKey: string;
  let closeServer: () => Promise<void>;

  async function describeRun(runId: string, apiKey = key): Promise<Record<string, unknown>> {
    const response = await fetch(`${baseUrl}/v1/runs/${runId}`, {
      headers: { authorization: `Bearer ${apiKey}` },
    });
    return (await response.json()) as Record<string, unknown>;
  }

  async function startRun(): Promise<string> {
    const response = await fetch(`${baseUrl}/v1/runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ workflowType: "ticker", input: { round: 1 } }),
    });
    return ((await response.json()) as { run: { runId: string } }).run.runId;
  }

  async function decide(
    runId: string,
    event:
      | { readonly type: "run_continued_as_new"; readonly input: unknown }
      | { readonly type: "run_completed"; readonly result: unknown },
  ): Promise<void> {
    await createResultRecorder(database.pool, undefined, {
      queueName: "default",
    }).recordWorkflowTaskResult({
      runId,
      taskKey: `decide-${runId}`,
      expectedSeq: 1,
      events: [event],
    });
  }

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    const api = createApiServer(database.pool, { queueName: "default" });
    await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${String((api.server.address() as AddressInfo).port)}`;
    closeServer = () =>
      new Promise<void>((resolve) => {
        api.server.close(() => {
          resolve();
        });
        api.server.closeAllConnections();
      });
    key = (await issueTestKey(api.apiKeys, "chains")).key;
    otherKey = (await issueTestKey(api.apiKeys, "elsewhere")).key;
  });

  afterAll(async () => {
    await closeServer();
    await database.close();
  });

  it("names the next run of the chain, one hop at a time", async () => {
    const first = await startRun();
    await decide(first, { type: "run_continued_as_new", input: { round: 2 } });
    const second = (await describeRun(first))["continuedAsRunId"] as string;
    await decide(second, { type: "run_continued_as_new", input: { round: 3 } });
    const third = (await describeRun(second))["continuedAsRunId"] as string;
    await decide(third, { type: "run_completed", result: 3 });

    expect(new Set([first, second, third]).size).toBe(3);
    expect(await describeRun(first)).toMatchObject({
      status: "CONTINUED_AS_NEW",
      continuedAsRunId: second,
    });
    expect(await describeRun(third)).toMatchObject({
      status: "COMPLETED",
      input: { round: 3 },
      result: 3,
    });
  });

  it("leaves the field out for a run that did not continue", async () => {
    const open = await startRun();
    const completed = await startRun();
    await decide(completed, { type: "run_completed", result: null });

    expect(await describeRun(open)).not.toHaveProperty("continuedAsRunId");
    expect(await describeRun(completed)).not.toHaveProperty("continuedAsRunId");
  });

  it("does not show the chain to another namespace", async () => {
    const first = await startRun();
    await decide(first, { type: "run_continued_as_new", input: { round: 2 } });

    expect(await describeRun(first, otherKey)).toMatchObject({ error: { code: "not_found" } });
  });
});
