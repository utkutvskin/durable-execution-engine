import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { reportFileName } from "../../scripts/api-report-lib.mjs";

const root = path.resolve(import.meta.dirname, "..", "..");

const COVERED = [
  "@dee/core",
  "@dee/worker",
  "@dee/api",
  "@dee/client",
  "@dee/ui",
  "@dee/cli",
] as const;
const WITH_INTERNAL_ENTRY = ["core", "worker", "api", "client"] as const;

const FROZEN_MODULES = {
  priorities: "packages/core/src/run/priority.ts",
  "concurrency keys": "packages/core/src/queue/concurrency-keys.ts",
  "rate limits": "packages/core/src/quota/shared-rate-limiter.ts",
  "rate limit buckets": "packages/core/src/quota/token-bucket.ts",
  "debounce and singleton starts": "packages/core/src/run/start-policies.ts",
  pauses: "packages/core/src/pause/pauses.ts",
  "reset and fork": "packages/core/src/reset/reset-run.ts",
  "batch operations": "packages/core/src/batch/batch-operations.ts",
  "the batch workflow": "packages/core/src/batch/batch-workflow.ts",
  "the audit log": "packages/api/src/audit-log.ts",
};

const DECLARATION =
  /^export (?:declare |async |abstract )*(?:class|interface|type|const|function) (\w+)/;

interface Declaration {
  readonly name: string;
  readonly experimental: boolean;
  readonly lines: readonly string[];
}

function read(relative: string): string {
  return readFileSync(path.join(root, relative), "utf8");
}

function reportOf(packageName: string): string {
  return read(path.join("api-reports", reportFileName(packageName)));
}

function declarationsOf(report: string): readonly Declaration[] {
  const declarations: { name: string; experimental: boolean; lines: string[] }[] = [];
  let comment = "";
  for (const line of report.split("\n")) {
    const name = DECLARATION.exec(line)?.[1];
    if (name !== undefined) {
      declarations.push({ name, experimental: comment.includes("@experimental"), lines: [line] });
    } else if (!line.startsWith("//")) {
      declarations.at(-1)?.lines.push(line);
    }
    comment = line.startsWith("//") ? comment + line : "";
  }
  return declarations;
}

function untaggedUses(
  declarations: readonly Declaration[],
  experimentalNames: readonly string[],
): readonly string[] {
  const pattern = new RegExp(`\\b(${experimentalNames.join("|")})\\b`);
  return declarations
    .filter((declaration) => !declaration.experimental)
    .flatMap(({ name, lines }) =>
      lines
        .filter(
          (line, index) =>
            !line.trimStart().startsWith("//") &&
            pattern.test(line) &&
            lines[index - 1]?.includes("@experimental") !== true,
        )
        .map((line) => `${name}: ${line.trim()}`),
    );
}

function exportedNames(module: string): readonly string[] {
  return [...read(module).matchAll(/export (?:type )?\{([^}]*)\}/g)].flatMap((match) =>
    (match[1] ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name.length > 0),
  );
}

const experimentalNames = COVERED.flatMap((name) => declarationsOf(reportOf(name)))
  .filter((declaration) => declaration.experimental)
  .map((declaration) => declaration.name);

describe("the stable surface", () => {
  it.each(COVERED)("%s names no internal and no unexported type in its report", (packageName) => {
    const report = reportOf(packageName);
    expect(report).not.toMatch(/from '@dee\/\w+\/internal'/);
    expect(report).not.toContain("ae-forgotten-export");
  });

  it.each(COVERED)("%s reaches an experimental type only through a tagged member", (name) => {
    expect(experimentalNames).toContain("ConcurrencyRule");
    expect(untaggedUses(declarationsOf(reportOf(name)), experimentalNames)).toEqual([]);
  });

  it("finds an experimental type a stable declaration uses without a tag", () => {
    const declarations = declarationsOf(
      [
        "// @public @experimental",
        "export interface Rule {",
        "}",
        "",
        "// @public",
        "export interface Options {",
        "    // @experimental",
        "    readonly tagged?: Rule;",
        "    // (undocumented)",
        "    readonly plain?: Rule;",
        "}",
      ].join("\n"),
    );
    expect(untaggedUses(declarations, ["Rule"])).toEqual(["Options: readonly plain?: Rule;"]);
  });

  it.each(WITH_INTERNAL_ENTRY)("%s exports every name from one entry point only", (directory) => {
    const stable = exportedNames(`packages/${directory}/src/index.ts`);
    const internal = exportedNames(`packages/${directory}/src/internal.ts`);
    expect(stable.length).toBeGreaterThan(0);
    expect(internal.filter((name) => stable.includes(name))).toEqual([]);
    expect(new Set(internal).size).toBe(internal.length);
  });

  it("keeps the replay engine and the task handlers behind the internal entry points", () => {
    expect(exportedNames("packages/core/src/internal.ts")).toEqual(
      expect.arrayContaining(["runDecisionLoop", "createLiveSession", "createTaskQueue"]),
    );
    expect(exportedNames("packages/worker/src/internal.ts")).toEqual(
      expect.arrayContaining(["createWorker", "createEngineTaskHandler"]),
    );
    expect(exportedNames("packages/api/src/internal.ts")).toEqual(
      expect.arrayContaining(["createRunService", "createRoutes"]),
    );
  });

  it.each(Object.entries(FROZEN_MODULES))("tags every export of %s", (_feature, module) => {
    const lines = read(module).split("\n");
    const untagged = lines.flatMap((line, index) => {
      const name = DECLARATION.exec(line)?.[1];
      return name !== undefined && lines[index - 2]?.trim() !== "* @experimental" ? [name] : [];
    });
    expect(lines.some((line) => DECLARATION.test(line))).toBe(true);
    expect(untagged).toEqual([]);
  });

  it("tags payload encryption but not the payload codec it plugs into", () => {
    const tagged = declarationsOf(reportOf("@dee/core"));
    const isExperimental = (name: string): boolean | undefined =>
      tagged.find((declaration) => declaration.name === name)?.experimental;
    expect(isExperimental("createEncryptionCodec")).toBe(true);
    expect(isExperimental("parseEncryptionKeys")).toBe(true);
    expect(isExperimental("PayloadCodec")).toBe(false);
  });

  it.each([
    "examples/agent-loop/src/index.ts",
    "examples/agent-loop/src/workflow.ts",
    "examples/agent-loop/src/steps.ts",
    "examples/express/src/app.ts",
    "examples/express/src/server.ts",
    "examples/express/src/workflow.ts",
    "examples/hello/src/index.ts",
    "examples/outbox/src/index.ts",
    "examples/payment-saga/src/index.ts",
    "examples/payment-saga/src/workflow.ts",
    "examples/payment-saga/src/steps.ts",
    "examples/etl-pipeline/src/index.ts",
    "examples/etl-pipeline/src/workflows.ts",
    "examples/etl-pipeline/src/steps.ts",
    "docs/EMBEDDING.md",
    "docs/CLIENT.md",
    "docs/CLI.md",
    "README.md",
  ])("%s shows no internal entry point", (file) => {
    expect(read(file)).not.toMatch(/@dee\/\w+\/internal/);
  });
});
