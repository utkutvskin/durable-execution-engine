import { afterEach, describe, expect, it } from "vitest";
import { defineQuery, defineSignal, defineStep, defineUpdate, defineWorkflow } from "@dee/core";
import { startTestEnvironment, type TestEnvironment } from "../../cli/src/test-support.ts";
import { createClient, type Client } from "./index.ts";

interface ListInput {
  readonly owner: string;
}

interface ListResult {
  readonly titles: readonly string[];
  readonly closedBy: string;
}

const add = defineUpdate<string, number>("add");
const close = defineSignal<{ readonly by: string }>("close");
const titlesQuery = defineQuery<{ readonly prefix: string } | undefined, readonly string[]>(
  "titles",
);

const normalize = defineStep<{ readonly title: string }, string>("list.normalize", {
  handler: ({ title }) => title.trim().toLowerCase(),
});

const readingList = defineWorkflow<ListInput, ListResult>("reading-list", async (ctx) => {
  const titles: string[] = [];
  ctx.setQueryHandler(titlesQuery, (filter) =>
    titles.filter((title) => title.startsWith(filter?.prefix ?? "")),
  );
  ctx.setUpdateHandler(add, {
    validate: (title) => {
      if (title.length === 0) {
        throw new Error("a title must not be empty");
      }
    },
    handler: async (title) => {
      const normalized = await ctx.step(normalize, { title });
      if (titles.includes(normalized)) {
        throw new Error(`${normalized} is on the list already`);
      }
      titles.push(normalized);
      return titles.length;
    },
  });
  const { by } = await ctx.waitForSignal(close);
  return { titles, closedBy: by };
});

const turn = defineSignal<{ readonly last: boolean }>("turn");
const pageQuery = defineQuery<undefined, number>("page");
const jump = defineUpdate<number, number>("jump");

const pager = defineWorkflow<{ readonly page: number }, number>("pager", async (ctx, input) => {
  let page = input.page;
  ctx.setQueryHandler(pageQuery, () => page);
  ctx.setUpdateHandler(jump, {
    handler: (pages) => {
      page += pages;
      return page;
    },
  });
  const { last } = await ctx.waitForSignal(turn);
  return last ? page : ctx.continueAsNew({ page: page + 1 });
});

describe("the client against a real api and engine", () => {
  let current: TestEnvironment | undefined;

  afterEach(async () => {
    await current?.close();
    current = undefined;
  });

  async function boot(): Promise<Client> {
    current = await startTestEnvironment({ workflows: [readingList, pager], steps: [normalize] });
    const { url, apiKey } = current.environment;
    return createClient({ baseUrl: url, apiKey });
  }

  it("drives one run through every method of its handle", async () => {
    const client = await boot();
    const handle = await client.start(readingList, { owner: "ada" });

    expect(await handle.query(titlesQuery)).toEqual([]);
    expect(await handle.update(add, " Dune ")).toBe(1);
    expect(await handle.update(add, "Emma")).toBe(2);
    expect(await handle.query(titlesQuery)).toEqual(["dune", "emma"]);
    expect(await handle.query(titlesQuery, { prefix: "e" })).toEqual(["emma"]);
    expect(await handle.describe()).toMatchObject({
      runId: handle.runId,
      workflowType: "reading-list",
      status: "RUNNING",
      input: { owner: "ada" },
    });
    expect(await handle.signal(close, { by: "ada" })).toMatchObject({
      runId: handle.runId,
      duplicate: false,
    });
    expect(await handle.result()).toEqual({ titles: ["dune", "emma"], closedBy: "ada" });
  });

  it("tells a rejected update from one whose handler threw, and applies an id once", async () => {
    const client = await boot();
    const handle = await client.start(readingList, { owner: "ada" });

    await expect(handle.update(add, "")).rejects.toMatchObject({
      name: "ApiError",
      code: "update_rejected",
    });
    expect(await handle.update(add, "Dune", { updateId: "u-1" })).toBe(1);
    expect(await handle.update(add, "Dune", { updateId: "u-1" })).toBe(1);
    await expect(handle.update(add, "Dune")).rejects.toMatchObject({
      name: "UpdateFailedError",
      failure: { message: "dune is on the list already" },
    });
    expect(await handle.query(titlesQuery)).toEqual(["dune"]);
  });

  it("rejects the result of a cancelled run", async () => {
    const client = await boot();
    const handle = await client.start(readingList, { owner: "ada" });

    await handle.cancel("not needed");

    await expect(handle.result()).rejects.toMatchObject({
      name: "RunNotCompletedError",
      runId: handle.runId,
      status: "CANCELLED",
    });
  });

  it("returns the same run for a repeated idempotency key and takes it up by its id", async () => {
    const client = await boot();
    const options = { idempotencyKey: "list-of-ada" };
    const first = await client.start(readingList, { owner: "ada" }, options);
    const second = await client.start(readingList, { owner: "ada" }, options);
    const again = client.handle(readingList, first.runId);

    expect(second.runId).toBe(first.runId);
    await again.signal(close, { by: "grace" });
    expect((await first.result()).closedBy).toBe("grace");
  });

  it("follows a workflow that continues as new with every method", async () => {
    const client = await boot();
    const handle = await client.start(pager, { page: 1 });
    await handle.signal(turn, { last: false });
    await expect.poll(async () => (await handle.describe()).runId).not.toBe(handle.runId);

    const late = client.handle(pager, handle.runId);
    expect(await late.query(pageQuery)).toBe(2);
    expect(await client.handle(pager, handle.runId).update(jump, 10)).toBe(12);
    const receipt = await client.handle(pager, handle.runId).signal(turn, { last: true });

    expect(receipt.runId).not.toBe(handle.runId);
    expect(await client.handle(pager, handle.runId).result()).toBe(12);
  });
});
