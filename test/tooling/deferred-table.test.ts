import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ARCHIVE_FILE,
  BACKLOG_FILE,
  DEFERRED_FILE,
  STATE_FILE,
  checkDeferredTable,
  checkPlans,
  closingCommits,
  countDeferred,
  lastCompletedDay,
  parseArchiveEntries,
  parseBacklogDays,
  parseTable,
} from "../../scripts/deferred-table-lib.mjs";

const root = path.resolve(import.meta.dirname, "..", "..");

function git(...args: readonly string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function reviewTriage(decision: string): string[] {
  const review = readFileSync(path.join(root, "docs", "process", "REVIEW-0.2.md"), "utf8");
  const row = review.split("\n").find((line) => line.startsWith(`| ${decision} `));
  return (row?.split("|")[2] ?? "")
    .trim()
    .split(", ")
    .filter((feature) => feature.length > 0);
}

function frozenList(markdown: string, label: string): string[] {
  const section = markdown.slice(
    markdown.indexOf("## Frozen features"),
    markdown.indexOf("## Edges"),
  );
  const list = section.slice(section.indexOf(label)).split("\n\n")[1] ?? "";
  return list
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2));
}

function hasCompleteHistory(): boolean {
  try {
    return git("rev-parse", "--is-shallow-repository") === "false";
  } catch {
    return false;
  }
}

const ARCHIVE = [
  "# Deferred entries up to day 72",
  "",
  "## E01 Jaeger check of the span tree (day 24)",
  "",
  "Text.",
  "",
  "## E02 Production entry points of the cli (day 30, mostly closed on day 39)",
  "",
  "Text.",
].join("\n");

function table(...rows: readonly string[]): string {
  return [
    "# Deferred",
    "",
    "| id | area | kind | day | edge | plan | status |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    "After the table.",
  ].join("\n");
}

function check(...rows: readonly string[]): string[] {
  return checkDeferredTable(parseArchiveEntries(ARCHIVE), parseTable(table(...rows)));
}

describe("the deferred table check", () => {
  it("reads the entry number and the first day of each archived entry", () => {
    expect(parseArchiveEntries(ARCHIVE)).toEqual([
      { number: 1, title: "Jaeger check of the span tree (day 24)", day: 24 },
      {
        number: 2,
        title: "Production entry points of the cli (day 30, mostly closed on day 39)",
        day: 30,
      },
    ]);
  });

  it("accepts a table that has rows for every archived entry", () => {
    expect(
      check(
        "| E01.1 | observability | edge | 24 | the span tree was not seen in Jaeger | - | open |",
        "| E02.1 | cli | edge | 30 | no command lists keys | - | closed `41fa1d9` |",
        "| E02.2 | cli | edge | 30 | no command rotates a key | - | frozen |",
        "| E53.1 | tests | bug | 73 | an entry written after the archive | - | open |",
      ),
    ).toEqual([]);
  });

  it("reports an archived entry that has no row", () => {
    expect(check("| E01.1 | observability | edge | 24 | the span tree | - | open |")).toEqual([
      'entry E02 "Production entry points of the cli (day 30, mostly closed on day 39)" has no row in the table',
    ]);
  });

  it("reports an id used twice and the rows of an entry not numbered from 1", () => {
    expect(
      check(
        "| E01.1 | observability | edge | 24 | one | - | open |",
        "| E01.1 | observability | edge | 24 | two | - | open |",
        "| E02.2 | cli | edge | 30 | three | - | open |",
      ),
    ).toEqual([
      "line 6 (E01.1): the id is used twice",
      "the rows of entry E01 are not numbered 1 to 2",
      "the rows of entry E02 are not numbered 1 to 1",
    ]);
  });

  it("reports an unknown area, kind or status and a closed row without a commit", () => {
    expect(
      check(
        "| E01.1 | jaeger | feature | 24 | one | - | open |",
        "| E02.1 | cli | edge | 30 | two | - | closed |",
        "| E02.2 | cli | edge | 30 | three | - | done |",
      ),
    ).toEqual([
      'line 5 (E01.1): unknown area "jaeger"',
      'line 5 (E01.1): unknown kind "feature", expected one of bug, edge, perf, docs',
      'line 6 (E02.1): the status "closed" is not open, frozen, closed with a commit or merged into a row',
      'line 7 (E02.2): the status "done" is not open, frozen, closed with a commit or merged into a row',
    ]);
  });

  it("reports a row whose day differs from its entry and a row an extra pipe split", () => {
    expect(
      check(
        "| E01.1 | observability | edge | 39 | one | - | open |",
        "| E02.1 | cli | edge | 30 | a or | b | - | open |",
        "| E2.1 | cli | edge | 30 | three | - | open |",
      ),
    ).toEqual([
      "line 5 (E01.1): day 39 differs from day 24 of entry E01",
      "line 6 (E02.1): has 8 cells, expected 7",
      "line 7 (E2.1): the id is not of the form E<entry>.<n>",
      'entry E02 "Production entry points of the cli (day 30, mostly closed on day 39)" has no row in the table',
    ]);
  });

  it("accepts a row merged into another one and reports a merge that leads nowhere", () => {
    expect(
      check(
        "| E01.1 | release | edge | 24 | one | - | merged into `E02.1` |",
        "| E02.1 | release | edge | 30 | two | - | open |",
      ),
    ).toEqual([]);
    expect(
      check(
        "| E01.1 | release | edge | 24 | one | - | merged into `E02.1` |",
        "| E02.1 | release | edge | 30 | two | - | merged into `E09.1` |",
      ),
    ).toEqual([
      "line 5 (E01.1): is merged into E02.1, which is merged itself",
      "line 6 (E02.1): is merged into E09.1, which has no row",
    ]);
  });

  it("refuses a file without the table and names the commits of closed rows", () => {
    expect(() => parseTable("# Deferred\n\nNo table.")).toThrow(/no table with the header/);
    expect(
      closingCommits(
        parseTable(
          table(
            "| E01.1 | observability | edge | 24 | one | - | closed `83cfba9` |",
            "| E02.1 | cli | edge | 30 | two | - | open |",
          ),
        ),
      ),
    ).toEqual(["83cfba9"]);
  });
});

const BACKLOG = [
  "## SECTION B",
  "",
  "#### Day 94: One clock",
  "",
  "- A step task reads the clock of the database (`E01.1`).",
  "",
  "#### Day 95: Another clock",
  "",
  "- Nothing named here.",
  "",
  "## SECTION C",
  "",
  "`E02.1` is named outside a day.",
].join("\n");

function checkPlanOf(...rows: readonly string[]): string[] {
  return checkPlans(parseTable(table(...rows)), parseBacklogDays(BACKLOG), 93);
}

describe("the plans of the deferred table", () => {
  it("reads the rows each day block of the backlog names", () => {
    expect([...parseBacklogDays(BACKLOG)]).toEqual([
      [94, new Set(["E01.1"])],
      [95, new Set()],
    ]);
  });

  it("reads the completed day of the newest state entry", () => {
    expect(
      lastCompletedDay(
        "- **Completed day:** when closed\n- **Completed day:** 93\n- **Completed day:** 92",
      ),
    ).toBe(93);
    expect(() => lastCompletedDay("# State")).toThrow(/names no completed day/);
  });

  it("reports an open bug that names neither a day nor the missing evidence", () => {
    expect(
      checkPlanOf(
        "| E01.1 | queue | bug | 24 | one | - | open |",
        "| E01.2 | queue | bug | 24 | two | owner: decide | open |",
        "| E01.3 | queue | bug | 24 | three | evidence: | open |",
      ),
    ).toEqual(
      ["line 5 (E01.1)", "line 6 (E01.2)", "line 7 (E01.3)"].map(
        (where) =>
          `${where}: an open bug names neither the day that takes it nor the evidence still missing`,
      ),
    );
  });

  it("accepts a named day, missing evidence, an owner's step and rows that need no plan", () => {
    expect(
      checkPlanOf(
        "| E01.1 | queue | bug | 24 | one | day 94 | open |",
        "| E01.2 | tests | bug | 24 | two | evidence: the log of a failing run | open |",
        "| E01.3 | release | edge | 24 | three | owner: choose a scope | open |",
        "| E01.4 | queue | perf | 24 | four | - | open |",
        "| E01.5 | queue | bug | 24 | five | - | closed `83cfba9` |",
        "| E01.6 | queue | edge | 24 | six | - | frozen |",
      ),
    ).toEqual([]);
  });

  it("reports a planned day that is over, is not in the backlog or does not name the row", () => {
    expect(
      checkPlanOf(
        "| E01.1 | queue | bug | 24 | one | day 93 | open |",
        "| E01.2 | queue | bug | 24 | two | day 95 | open |",
        "| E02.1 | queue | edge | 24 | three | day 200 | open |",
      ),
    ).toEqual([
      "line 5 (E01.1): is open but its plan, day 93, is over",
      "line 6 (E01.2): day 95 of docs/BACKLOG.md does not name the row",
      "line 7 (E02.1): day 200 of docs/BACKLOG.md does not name the row",
    ]);
  });

  it("reports a plan of an unknown form on a row that is not a bug", () => {
    expect(checkPlanOf("| E01.1 | queue | edge | 24 | one | soon | open |")).toEqual([
      'line 5 (E01.1): the plan "soon" is not "day N", "evidence: ...", "owner: ..." or "-"',
    ]);
  });

  it("makes the script exit with 1 on an open bug planted without a plan", () => {
    const planted = mkdtempSync(path.join(tmpdir(), "dee-deferred-"));
    try {
      for (const file of [ARCHIVE_FILE, BACKLOG_FILE, DEFERRED_FILE, STATE_FILE]) {
        cpSync(path.join(root, file), path.join(planted, file));
      }
      const script = path.join(root, "scripts", "deferred-table.mjs");
      const run = (): ReturnType<typeof spawnSync> =>
        spawnSync(process.execPath, [script, planted], { encoding: "utf8" });
      expect(run()).toMatchObject({ status: 0, stderr: "" });

      const file = path.join(planted, DEFERRED_FILE);
      const markdown = readFileSync(file, "utf8");
      const first = markdown.split("\n").find((line) => line.startsWith("| E01.1 ")) ?? "";
      const bug = "| E999.1 | queue | bug | 91 | planted without a plan | - | open |";
      writeFileSync(
        file,
        markdown.replace(first, () => `${bug}\n${first}`),
      );
      const failed = run();
      expect(failed.status).toBe(1);
      expect(failed.stderr).toMatch(
        /^line \d+ \(E999\.1\): an open bug names neither the day that takes it nor the evidence still missing\n$/,
      );
    } finally {
      rmSync(planted, { recursive: true, force: true });
    }
  });
});

describe("docs/DEFERRED.md", () => {
  it("has a row for every one of the 52 entries the archive keeps", () => {
    const counted = countDeferred(root);
    expect(counted.problems).toEqual([]);
    expect(counted.entries).toBe(52);
    expect(counted.rows).toBeGreaterThanOrEqual(counted.entries);
  });

  it("keeps the archive's entries in the order and with the days they were written", () => {
    const entries = parseArchiveEntries(readFileSync(path.join(root, ARCHIVE_FILE), "utf8"));
    expect(entries.map((entry) => entry.number)).toEqual(
      Array.from({ length: 52 }, (_, index) => index + 1),
    );
    expect(entries.every((entry) => entry.day !== undefined)).toBe(true);
    expect(entries[0]?.title).toBe("Jaeger check of the span tree (day 24)");
    expect(entries.at(-1)?.title).toBe("Time decisions still taken on a host clock (day 72)");
  });

  it("prints the counts from the script and exits 0", () => {
    const output = execFileSync(
      process.execPath,
      [path.join(root, "scripts", "deferred-table.mjs")],
      {
        encoding: "utf8",
      },
    );
    expect(output).toMatch(
      new RegExp(
        `^52 entries in ${ARCHIVE_FILE}, \\d+ rows in ${DEFERRED_FILE}: \\d+ open, \\d+ frozen, \\d+ closed, \\d+ merged\\nopen rows: \\d+ bug, \\d+ edge, \\d+ perf, \\d+ docs\\n$`,
      ),
    );
  });

  it.skipIf(!hasCompleteHistory())("names a commit of this repository for every closed row", () => {
    const rows = parseTable(readFileSync(path.join(root, DEFERRED_FILE), "utf8"));
    const commits = closingCommits(rows);
    expect(commits.length).toBeGreaterThan(0);
    const missing = commits.filter((commit) => {
      try {
        git("cat-file", "-e", `${commit}^{commit}`);
        return false;
      } catch {
        return true;
      }
    });
    expect(missing).toEqual([]);
  });

  it("lists the frozen features of docs/process/REVIEW-0.2.md above the table", () => {
    const deferred = readFileSync(path.join(root, DEFERRED_FILE), "utf8");
    const frozen = deferred.indexOf("## Frozen features");
    expect(frozen).toBeGreaterThan(-1);
    expect(frozen).toBeLessThan(deferred.indexOf("| id "));
    expect(reviewTriage("Freeze as experimental")).toHaveLength(10);
    expect(frozenList(deferred, "Freeze as experimental")).toEqual(
      reviewTriage("Freeze as experimental"),
    );
    expect(frozenList(deferred, "Stop extending")).toEqual(reviewTriage("Stop extending"));
  });
});
