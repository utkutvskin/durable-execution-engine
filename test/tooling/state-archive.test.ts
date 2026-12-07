import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..", "..");
const ARCHIVE = "docs/process/STATE-ARCHIVE.md";

interface Entry {
  readonly day: number;
  readonly text: string;
}

function entries(file: string): Entry[] {
  const text = readFileSync(path.join(root, file), "utf8");
  return text
    .split(/\n(?=## Day \d+)/)
    .slice(1)
    .map((chunk) => ({ day: Number(/^## Day (\d+)/.exec(chunk)?.[1]), text: chunk.trim() }));
}

function days(list: readonly Entry[]): number[] {
  return list.map((entry) => entry.day);
}

describe("the state archive", () => {
  const current = entries("STATE.md");
  const archived = entries(ARCHIVE);

  it("is named at the top of STATE.md", () => {
    const top = readFileSync(path.join(root, "STATE.md"), "utf8").split("\n## ")[0] ?? "";
    expect(existsSync(path.join(root, ARCHIVE))).toBe(true);
    expect(top).toContain(`\`${ARCHIVE}\``);
  });

  it("holds only entries older than every entry left in STATE.md", () => {
    expect(archived.length).toBeGreaterThan(0);
    const oldestCurrent = Math.min(...days(current));
    expect(days(archived).filter((day) => day >= oldestCurrent)).toEqual([]);
  });

  it("keeps every day from day 0 to the newest entry, with no gap", () => {
    const all = new Set([...days(current), ...days(archived)]);
    const newest = Math.max(...all);
    const missing = Array.from({ length: newest + 1 }, (_, day) => day).filter(
      (day) => !all.has(day),
    );
    expect(missing).toEqual([]);
  });

  it("keeps each entry in one file only", () => {
    const archivedTexts = new Set(archived.map((entry) => entry.text));
    expect(
      current.filter((entry) => archivedTexts.has(entry.text)).map((entry) => entry.day),
    ).toEqual([]);
  });

  it("keeps the newest entry at the top of both files", () => {
    for (const list of [current, archived]) {
      const listed = days(list);
      expect(listed).toEqual([...listed].sort((a, b) => b - a));
    }
  });

  it("keeps the status, completed day and blocker fields of every moved entry", () => {
    const incomplete = archived
      .filter((entry) =>
        ["**Status:**", "**Completed day:**", "**BLOCKER:**"].some(
          (field) => !entry.text.includes(field),
        ),
      )
      .map((entry) => entry.day);
    expect(incomplete).toEqual([]);
  });
});
