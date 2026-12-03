import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  new URL("../../.github/workflows/deadlock-gate.yml", import.meta.url),
  "utf8",
);

describe(".github/workflows/deadlock-gate.yml", () => {
  it("runs nightly, by hand, and on pushes that touch the lock paths", () => {
    expect(source).toMatch(/schedule:\s*\n\s*- cron: "\d+ \d+ \* \* \*"/);
    expect(source).toContain("workflow_dispatch:");
    const paths = /push:\s*\n\s*paths:\s*\n((?:\s*- ".*"\n)+)/.exec(source)?.[1] ?? "";
    for (const watched of [
      "packages/core/migrations/**",
      "packages/core/src/recovery/**",
      "packages/core/src/queue/**",
      "packages/core/src/timers/**",
      "packages/worker/src/**",
    ]) {
      expect(paths).toContain(`- "${watched}"`);
    }
  });

  it("runs the same script a developer runs locally, with three copies", () => {
    expect(source).toMatch(/run: node scripts\/deadlock-gate\.mjs --copies 3\s*$/m);
  });

  it("uses the same current action majors as the main workflow", () => {
    expect(source).not.toMatch(/actions\/checkout@v[1-6]\b/);
    expect(source).not.toMatch(/actions\/setup-node@v[1-6]\b/);
    expect(source).not.toMatch(/pnpm\/action-setup@v[1-5]\b/);
  });
});
