import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  new URL("../../.github/workflows/verify-under-load.yml", import.meta.url),
  "utf8",
);
const schedules = [
  "../../.github/workflows/chaos-nightly.yml",
  "../../.github/workflows/deadlock-gate.yml",
].map((file) => /- cron: "(.*)"/.exec(readFileSync(new URL(file, import.meta.url), "utf8"))?.[1]);

describe(".github/workflows/verify-under-load.yml", () => {
  it("runs nightly and by hand, at an hour the other nightly jobs do not use", () => {
    const cron = /schedule:\s*\n\s*- cron: "(\d+ \d+ \* \* \*)"/.exec(source)?.[1];

    expect(cron).toBeDefined();
    expect(source).toContain("workflow_dispatch:");
    expect(schedules).not.toContain(cron);
    expect(source).not.toMatch(/^\s*push:/m);
  });

  it("runs the same script a developer runs locally, three copies on two CPUs", () => {
    expect(source).toMatch(/run: node scripts\/verify-under-load\.mjs --copies 3 --cpus 2\s*$/m);
  });

  it("installs the browser the e2e test needs on CI, as the main workflow does", () => {
    expect(source).toContain("npx playwright-core install --with-deps chromium");
    expect(source).toContain("PLAYWRIGHT_CHROMIUM_PATH=");
  });

  it("uses the same current action majors as the main workflow", () => {
    expect(source).not.toMatch(/actions\/checkout@v[1-6]\b/);
    expect(source).not.toMatch(/actions\/setup-node@v[1-6]\b/);
    expect(source).not.toMatch(/pnpm\/action-setup@v[1-5]\b/);
  });
});
