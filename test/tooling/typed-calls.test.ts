import { beforeAll, describe, expect, it } from "vitest";
import {
  exampleSnippets,
  guideFiles,
  guideSnippets,
  markdownSnippets,
  namedCalls,
  type NamedCall,
  type Naming,
} from "./typed-calls-lib.ts";

function named(calls: readonly NamedCall[], ...namings: readonly Naming[]): string[] {
  return calls
    .filter((call) => namings.includes(call.naming))
    .map((call) => `${call.file}:${String(call.line)} ${call.text}`);
}

describe("the calls a reader copies", () => {
  let examples: NamedCall[];
  let guides: NamedCall[];

  beforeAll(() => {
    const exampleSources = exampleSnippets();
    const files = new Set(exampleSources.map((snippet) => snippet.file));
    const calls = namedCalls([...exampleSources, ...guideSnippets()]);
    examples = calls.filter((call) => files.has(call.file));
    guides = calls.filter((call) => !files.has(call.file));
  }, 60_000);

  it("name every step, child, signal and query of an example by its definition", () => {
    expect(named(examples, "string", "unresolved")).toEqual([]);
  });

  it("name every step, child, signal and query of the docs by its definition", () => {
    expect(named(guides, "string")).toEqual([]);
  });

  it("are found in every example and in the pages that show workflow code", () => {
    const packages = new Set(examples.map((call) => call.file.split("/")[1]));
    expect([...packages].sort()).toEqual([
      "agent-loop",
      "etl-pipeline",
      "express",
      "hello",
      "outbox",
      "payment-saga",
    ]);
    expect([...new Set(guides.map((call) => call.file))]).toEqual(
      expect.arrayContaining([
        "docs/API.md",
        "docs/CLI.md",
        "docs/CLIENT.md",
        "docs/CONCEPTS.md",
        "docs/VERSIONING.md",
      ]),
    );
  });
});

describe("the search for string-named calls", () => {
  it("finds a name given as a literal, a template, a constant or a union with a string", () => {
    const text = [
      'import { defineStep, defineWorkflow } from "@dee/core";',
      'const NAMES = { charge: "charge" } as const;',
      'const refund = defineStep<object, string>("refund");',
      'export const order = defineWorkflow("order", async (ctx, input: { either: boolean }) => {',
      '  await ctx.step<string>("charge", {});',
      "  await ctx.step(`charge`, {});",
      "  await ctx.step(NAMES.charge, {});",
      '  await ctx.executeChild(input.either ? "ship" : "hold", {});',
      "  await ctx.step(refund, {});",
      "});",
    ].join("\n");

    const calls = namedCalls([{ file: "order.ts", line: 1, text }]);

    expect(calls.map((call) => [call.line, call.naming])).toEqual([
      [5, "string"],
      [6, "string"],
      [7, "string"],
      [8, "string"],
      [9, "definition"],
    ]);
  }, 60_000);

  it("follows a name that another file of an example exports", () => {
    const file = "examples/hello/src/index.ts";
    const text = [
      'import type { WorkflowContext } from "@dee/core";',
      'import { PAYMENT_SAGA, paymentSaga } from "../../payment-saga/src/workflow.ts";',
      'import { missing } from "./missing.ts";',
      "export async function run(ctx: WorkflowContext, input: never): Promise<void> {",
      "  await ctx.executeChild(PAYMENT_SAGA, input);",
      "  await ctx.executeChild(paymentSaga, input);",
      "  await ctx.executeChild(missing, input);",
      "}",
    ].join("\n");

    const calls = namedCalls([{ file, line: 1, text }]);

    expect(calls.map((call) => call.naming)).toEqual(["string", "definition", "unresolved"]);
  }, 60_000);

  it("reads the ts blocks and the inline calls of a page and reports the line in the page", () => {
    const page = [
      'Call `ctx.step()` or `ctx.step(charge, input)`, not `ctx.step<string>("charge", {})`.',
      "",
      "```sh",
      'wf run signal "charge"',
      "```",
      "",
      "```ts",
      "const input = {};",
      'await ctx.waitForSignal("paid");',
      "```",
    ].join("\n");

    const calls = namedCalls(markdownSnippets("page.md", page));

    expect(calls.map(({ line, naming }) => [line, naming])).toEqual([
      [1, "unresolved"],
      [1, "string"],
      [9, "string"],
    ]);
  }, 60_000);

  it("leaves out the records of past days and reads every other page", () => {
    const files = guideFiles();
    expect(files).toEqual(expect.arrayContaining(["README.md", "docs/EMBEDDING.md"]));
    expect(files.filter((file) => /REVIEW|process/.test(file))).toEqual([]);
  });
});
