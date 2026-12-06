import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  new URL("../../.github/workflows/quickstart.yml", import.meta.url),
  "utf8",
);

describe(".github/workflows/quickstart.yml", () => {
  it("runs on pushes to main, on pull requests and by hand", () => {
    expect(source).toMatch(/push:\s*\n\s*branches: \[main\]/);
    expect(source).toContain("pull_request:");
    expect(source).toContain("workflow_dispatch:");
  });

  it("follows the README quick start with the script a developer runs, cloning the checked out commit", () => {
    expect(source).toContain("node /source/scripts/quickstart.mjs --source /source");
    expect(source).toContain('-v "$PWD:/source:ro"');
  });

  it("runs in a clean node:22 container with nothing installed but pnpm through corepack", () => {
    expect(source).toMatch(/\bnode:22 sh -c '/);
    expect(source).toContain("corepack enable");
    expect(source).not.toContain("pnpm/action-setup");
    expect(source).not.toContain("actions/setup-node");
  });

  it("gives the quick start a Postgres 16 to reach at the README's default address", () => {
    expect(source).toContain("image: postgres:16");
    expect(source).toContain("DATABASE_URL=postgres://dee:dee@localhost:5432/dee");
  });
});
