import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HELP_TEXT } from "../../packages/cli/src/main.ts";
import { workflows } from "../../examples/hello/src/index.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));

function read(relative: string): string {
  return readFileSync(path.join(root, relative), "utf8");
}

function workspaceManifests(): string[] {
  const manifests = ["package.json"];
  for (const group of ["packages", "apps", "examples"]) {
    for (const entry of readdirSync(path.join(root, group), { withFileTypes: true })) {
      const manifest = path.join(group, entry.name, "package.json");
      if (entry.isDirectory() && existsSync(path.join(root, manifest))) {
        manifests.push(manifest);
      }
    }
  }
  return manifests;
}

function latestChangelogVersion(): string {
  const match = /^## \[(\d+\.\d+\.\d+)\] - (\d{4}-\d{2}-\d{2})$/m.exec(read("CHANGELOG.md"));
  if (match?.[1] === undefined) {
    throw new Error("CHANGELOG.md has no released version heading");
  }
  return match[1];
}

const DOCUMENTS = [
  "README.md",
  "CHANGELOG.md",
  "docs/ARCHITECTURE.md",
  "docs/CONCEPTS.md",
  "docs/DEPLOYMENT.md",
  "docs/ROADMAP.md",
  "docs/API.md",
  "docs/CLI.md",
  "docs/EXAMPLES.md",
  "docs/UPGRADING.md",
];

function migrationIds(): string[] {
  return readdirSync(path.join(root, "packages/core/migrations"))
    .filter((name) => name.endsWith(".up.sql"))
    .map((name) => name.slice(0, -".up.sql".length))
    .sort();
}

function migrationsOf(version: string): string[] {
  const fixture = JSON.parse(read(`test/fixtures/upgrade-v${version}/fixture.json`)) as {
    migrations: string[];
  };
  return fixture.migrations;
}

function sectionOf(document: string, heading: string): string {
  const start = document.indexOf(`\n${heading}`);
  if (start === -1) {
    throw new Error(`no heading starts with "${heading}"`);
  }
  const end = document.indexOf("\n## ", start + 1);
  return document.slice(start, end === -1 ? undefined : end);
}

describe("release 0.3.0", () => {
  it("gives every workspace package the version of the latest changelog entry", () => {
    const version = latestChangelogVersion();
    const versions = workspaceManifests().map((manifest) => ({
      manifest,
      version: (JSON.parse(read(manifest)) as { version: string }).version,
    }));
    expect(versions.length).toBeGreaterThanOrEqual(8);
    expect(versions.filter((entry) => entry.version !== version)).toEqual([]);
    expect(version).toBe("0.3.0");
  });

  it("links the changelog entry to the release tag", () => {
    expect(read("CHANGELOG.md")).toContain(
      "[0.3.0]: https://github.com/utkutvskin/durable-execution-engine/releases/tag/v0.3.0",
    );
    expect(read("CHANGELOG.md")).toContain(
      "[0.2.0]: https://github.com/utkutvskin/durable-execution-engine/releases/tag/v0.2.0",
    );
    expect(read("CHANGELOG.md")).toContain(
      "[0.1.1]: https://github.com/utkutvskin/durable-execution-engine/releases/tag/v0.1.1",
    );
    expect(read("CHANGELOG.md")).toContain(
      "[0.1.0]: https://github.com/utkutvskin/durable-execution-engine/releases/tag/v0.1.0",
    );
  });

  it("builds the image in three stages and runs it as an unprivileged user", () => {
    const dockerfile = read("Dockerfile");
    const stages = [...dockerfile.matchAll(/^FROM (\S+) AS (\S+)$/gm)].map((match) => match[2]);
    expect(stages).toEqual(["base", "build", "runtime"]);
    expect(dockerfile).toMatch(/^FROM node:22-slim AS base$/m);
    expect(dockerfile).toContain("pnpm install --frozen-lockfile --prod");
    expect(dockerfile).toMatch(/^USER node$/m);
    expect(dockerfile).toContain("COPY --from=build");
    expect(dockerfile).toMatch(/^HEALTHCHECK .*\\\n\s+CMD .*\/health/m);
    expect(dockerfile).toMatch(/^ENTRYPOINT \["node", "packages\/cli\/bin\/wf\.js"\]$/m);
  });

  it("keeps the build context free of dependencies, secrets and state", () => {
    const ignored = read(".dockerignore").split("\n");
    for (const entry of ["**/node_modules", ".git", ".env", ".wf"]) {
      expect(ignored).toContain(entry);
    }
  });

  it("offers the image through a compose profile that waits for a healthy database", () => {
    const compose = read("docker-compose.yml");
    expect(compose).toMatch(/^ {2}migrate:$/m);
    expect(compose).toMatch(/^ {2}api:$/m);
    expect(compose).toMatch(/^ {2}worker:$/m);
    expect(compose).toContain("condition: service_completed_successfully");
    expect(compose).toContain("build: .");
    expect(compose).toContain("condition: service_healthy");
  });

  it("builds and smoke tests the image in CI", () => {
    const workflow = read(".github/workflows/ci.yml");
    expect(workflow).toMatch(/^ {2}docker:$/m);
    expect(workflow).toContain("docker build -t dee:ci .");
    expect(workflow).toContain("run start payment-saga");
  });

  it("points the quick start at a module that defines the workflow it starts", () => {
    const readme = read("README.md");
    expect(readme).toContain(
      "npx wf dev --module examples/hello/src/index.ts --example payment-saga",
    );
    expect(readme).toContain("npx wf run start hello");
    expect(workflows.map((workflow) => workflow.workflowType)).toContain("hello");
  });

  it("uses only commands that wf help lists in the documents' wf examples", () => {
    const commands = new Set(
      HELP_TEXT.split("\n")
        .filter((line) => /^ {2}[a-z]/.test(line))
        .map((line) => line.trim().split(" ")[0]),
    );
    const used = new Set<string>();
    for (const document of DOCUMENTS) {
      for (const match of read(document).matchAll(/^(?:\$ )?(?:npx wf|wf) ([a-z]+)/gm)) {
        if (match[1] !== undefined) {
          used.add(match[1]);
        }
      }
    }
    expect(used.size).toBeGreaterThanOrEqual(4);
    expect([...used].filter((command) => !commands.has(command))).toEqual([]);
  });

  it("only mentions files that exist", () => {
    const missing: string[] = [];
    for (const document of DOCUMENTS) {
      const text = read(document);
      for (const match of text.matchAll(
        /`((?:docs|packages|apps|examples|test)\/[^`\s*{}<>]+)`/g,
      )) {
        const target = match[1];
        if (target !== undefined && !existsSync(path.join(root, target))) {
          missing.push(`${document}: ${target}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("lists every document under docs in the readme", () => {
    const readme = read("README.md");
    const unlisted = readdirSync(path.join(root, "docs"))
      .filter((name) => name.endsWith(".md"))
      .filter((name) => !readme.includes(`docs/${name}`));
    expect(unlisted).toEqual([]);
  });

  it("draws the architecture with balanced mermaid diagrams", () => {
    const architecture = read("docs/ARCHITECTURE.md");
    const fences = architecture.match(/^```/gm) ?? [];
    const diagrams = architecture.match(/^```mermaid$/gm) ?? [];
    expect(diagrams.length).toBeGreaterThanOrEqual(3);
    expect(fences.length % 2).toBe(0);
  });

  it("explains each concept the backlog names", () => {
    const concepts = read("docs/CONCEPTS.md");
    for (const heading of [
      "## Replay and determinism",
      "## Versioning",
      "## Steps, retries and dead letters",
      "## Idempotency",
    ]) {
      expect(concepts).toContain(heading);
    }
  });

  it("names in the upgrade guide exactly the migrations v0.2.0 added to v0.1.1", () => {
    const old = migrationsOf("0.1.1");
    const added = migrationsOf("0.2.0").filter((id) => !old.includes(id));
    const guide = sectionOf(read("docs/UPGRADING.md"), "## From 0.1 to 0.2");
    expect(old).toHaveLength(20);
    expect(guide).toContain(`adds ${String(added.length)} migrations`);
    expect(guide).toContain(`\`${added[0] ?? ""}\` to \`${added.at(-1) ?? ""}\``);
    expect(guide).toContain(`to the ${String(old.length)} of v0.1.1`);
    expect(sectionOf(read("CHANGELOG.md"), "## [0.2.0]")).toContain(
      `It adds ${String(added.length)} migrations`,
    );
  });

  it("names in the upgrade guide and the notes exactly the migrations v0.3.0 adds to v0.2.0", () => {
    const old = migrationsOf("0.2.0");
    const added = migrationIds().filter((id) => !old.includes(id));
    const guide = sectionOf(read("docs/UPGRADING.md"), "## From 0.2 to 0.3");
    const notes = sectionOf(read("CHANGELOG.md"), "## [0.3.0]");
    const range = `${String(added.length)} migrations, \`${added[0] ?? ""}\` to \`${added.at(-1) ?? ""}\``;
    expect(old).toHaveLength(39);
    expect(guide).toContain(`adds ${range}`);
    expect(guide).toContain(`to the ${String(old.length)} of v0.2.0`);
    expect(notes).toContain(`It adds ${range}`);
  });

  it("lists the breaking changes in the notes and tells the reader what to change", () => {
    const notes = sectionOf(read("CHANGELOG.md"), "## [0.3.0]");
    const breaking = notes.slice(notes.indexOf("### Breaking"), notes.indexOf("### Safer"));
    const guide = sectionOf(read("docs/UPGRADING.md"), "## From 0.2 to 0.3");
    for (const changed of ["/internal`", "`@dee/cli`", "createApiServer", "STEP_TYPES"]) {
      expect(breaking).toContain(changed);
      expect(guide).toContain(changed);
    }
    expect(breaking).toContain("start_workflow");
    expect(guide).toContain("start_workflow");
  });

  it("names only packages with an internal entry point as having one", () => {
    const guide = sectionOf(read("docs/UPGRADING.md"), "## From 0.2 to 0.3");
    const named = [...guide.matchAll(/`@[^/`]+\/([a-z]+)\/internal`/g)].map((match) => match[1]);
    expect(named.length).toBeGreaterThan(0);
    for (const name of named) {
      expect(existsSync(path.join(root, `packages/${name ?? ""}/src/internal.ts`))).toBe(true);
    }
  });

  it("points every reader coming from an older version at the upgrade guide and its tests", () => {
    for (const document of [
      "README.md",
      "CHANGELOG.md",
      "docs/DEPLOYMENT.md",
      "docs/ARCHITECTURE.md",
    ]) {
      expect(read(document), document).toContain("docs/UPGRADING.md");
    }
    for (const version of ["0.1.1", "0.2.0"]) {
      const test = `test/upgrade/upgrade-from-v${version}.test.ts`;
      expect(read("docs/UPGRADING.md")).toContain(test);
      expect(existsSync(path.join(root, test))).toBe(true);
    }
  });

  it("lists the next candidates the backlog names in the roadmap", () => {
    const roadmap = read("docs/ROADMAP.md");
    for (const candidate of [
      "Streamed step output",
      "Worker deployment versioning",
      "A step-only worker SDK over HTTP",
      "Interceptors",
      "Keyed entities",
    ]) {
      expect(roadmap).toContain(`**${candidate}.**`);
    }
    expect(roadmap).toContain("## Deferred from v0.2 and v0.3");
    expect(roadmap).toContain("docs/DEFERRED.md");
  });

  it("names in the roadmap only deferred edges that are not closed yet", () => {
    const status = new Map(
      [...read("docs/DEFERRED.md").matchAll(/^\| (E\d+\.\d+) .*\| ([^|]+) \|$/gm)].map((row) => [
        row[1] ?? "",
        (row[2] ?? "").trim(),
      ]),
    );
    const named = [...read("docs/ROADMAP.md").matchAll(/`(E\d+\.\d+)`/g)].map((id) => id[1] ?? "");
    expect(named.length).toBeGreaterThan(0);
    const settled = named.filter((id) => !["open", "frozen"].includes(status.get(id) ?? "missing"));
    expect(settled).toEqual([]);
  });

  it("offers in the roadmap nothing for a version that is already released", () => {
    const [major, minor] = latestChangelogVersion().split(".").map(Number);
    const offered = [...read("docs/ROADMAP.md").matchAll(/candidates for v(\d+)\.(\d+)/g)];
    expect(offered).toHaveLength(1);
    expect(Number(offered[0]?.[1])).toBe(major);
    expect(Number(offered[0]?.[2])).toBe((minor ?? 0) + 1);
  });

  it("describes the current release in the readme and the deployment guide", () => {
    const version = latestChangelogVersion();
    expect(read("README.md")).toContain(`What you get in v${version}:`);
    expect(read("docs/DEPLOYMENT.md")).toContain(`It describes what v${version} does today`);
  });
});
