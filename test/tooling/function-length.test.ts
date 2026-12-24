import { fileURLToPath } from "node:url";
import { ESLint, Linter } from "eslint";
import { describe, expect, it } from "vitest";
import functionLength from "../../eslint-rules/function-length.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

function functionOf(lines: number, open = "function build() {", close = "}"): string {
  return [open, ...Array.from({ length: lines - 2 }, () => "  work();"), close].join("\n");
}

function severities(code: string): number[] {
  return new Linter()
    .verify(code, [
      {
        plugins: { "function-length": functionLength },
        rules: {
          "function-length/long-function": "warn",
          "function-length/oversized-function": "error",
        },
      },
    ])
    .map((message) => message.severity);
}

describe("the function length rules", () => {
  it("accept a function of 150 lines and warn about one of 151", () => {
    expect(severities(functionOf(150))).toEqual([]);
    expect(severities(functionOf(151))).toEqual([1]);
  });

  it("only warn about a function of 300 lines and fail one of 301", () => {
    expect(severities(functionOf(300))).toEqual([1]);
    expect(severities(functionOf(301)).sort()).toEqual([1, 2]);
  });

  it("count a nested function on its own and inside the function around it", () => {
    const nested = functionOf(301, "function inner() {");
    expect(severities(`function outer() {\n${nested}\n}`).filter((s) => s === 2)).toHaveLength(2);
  });

  it.each([
    "describe('a', () => {",
    "describe.skipIf(true)('a', () => {",
    "describe.each([1])('a', () => {",
  ])("leave out the suite callback of %s", (open) => {
    expect(severities(functionOf(400, open, "});"))).toEqual([]);
  });

  it("hold a test body and a helper inside a suite to the limits", () => {
    const test = functionOf(301, "it('works', () => {", "});");
    const helper = functionOf(301, "function helper() {");
    expect(severities(`describe('a', () => {\n${test}\n});`)).toContain(2);
    expect(severities(`describe('a', () => {\n${helper}\n});`)).toContain(2);
  });

  it.each([
    "packages/core/src/index.ts",
    "packages/api/src/server.test.ts",
    "apps/ui/src/client/app.ts",
  ])("apply to %s, the shorter limit as a warning and the longer one as an error", async (file) => {
    const config = (await new ESLint({ cwd: ROOT }).calculateConfigForFile(file)) as Linter.Config;
    expect(config.rules?.["function-length/long-function"]).toEqual([1]);
    expect(config.rules?.["function-length/oversized-function"]).toEqual([2]);
  });
});
