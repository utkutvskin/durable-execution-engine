import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The file that holds the table of deferred work.
 */
export const DEFERRED_FILE = "docs/DEFERRED.md";

/**
 * The file that keeps every deferred entry as it was written up to day 72,
 * one numbered section per entry.
 */
export const ARCHIVE_FILE = "docs/process/DEFERRED-ARCHIVE.md";

/**
 * The file whose day blocks the plans of the table point at.
 */
export const BACKLOG_FILE = "docs/BACKLOG.md";

/**
 * The file whose newest entry says which day was completed last.
 */
export const STATE_FILE = "STATE.md";

/**
 * The header row of the table in `docs/DEFERRED.md`.
 */
export const TABLE_HEADER = ["id", "area", "kind", "day", "edge", "plan", "status"];

/**
 * The kinds a row may have.
 */
export const KINDS = ["bug", "edge", "perf", "docs"];

/**
 * The areas a row may name.
 */
export const AREAS = [
  "runtime",
  "queue",
  "timers",
  "storage",
  "api",
  "cli",
  "ui",
  "embedded",
  "security",
  "observability",
  "chaos",
  "tests",
  "examples",
  "release",
];

const ROW_ID = /^E(\d{2,})\.(\d+)$/;
const STATUS = /^(open|frozen|closed `[0-9a-f]{7,40}`|merged into `E\d{2,}\.\d+`)$/;
const MERGED = /^merged into `(E\d{2,}\.\d+)`$/;
const PLAN_DAY = /^day (\d+)$/;
const PLAN_EVIDENCE = /^evidence: \S/;
const PLAN_OWNER = /^owner: \S/;
const DAY_HEADING = /^#### Day (\d+):/;
const ENTRY_HEADING = /^## E(\d{2,}) (.+)$/;

/**
 * Every numbered entry of the archive, in file order. An entry's day is the
 * first day its heading names.
 *
 * @param {string} markdown
 * @returns {{ number: number; title: string; day: number | undefined }[]}
 */
export function parseArchiveEntries(markdown) {
  const entries = [];
  for (const line of markdown.split("\n")) {
    const match = ENTRY_HEADING.exec(line);
    if (match !== null) {
      const day = /\(day (\d+)/.exec(match[2]);
      entries.push({
        number: Number(match[1]),
        title: match[2],
        day: day === null ? undefined : Number(day[1]),
      });
    }
  }
  return entries;
}

function cells(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/**
 * The rows of the table whose header is `TABLE_HEADER`, with the line each
 * row sits on. Throws when the markdown holds no such table.
 *
 * @param {string} markdown
 * @returns {{ line: number; cells: number; id: string; area: string; kind: string; day: string; edge: string; plan: string; status: string }[]}
 */
export function parseTable(markdown) {
  const lines = markdown.split("\n");
  const start = lines.findIndex(
    (line) => line.trim().startsWith("|") && cells(line).join(",") === TABLE_HEADER.join(","),
  );
  if (start === -1) {
    throw new Error(`no table with the header | ${TABLE_HEADER.join(" | ")} |`);
  }
  const rows = [];
  for (
    let index = start + 2;
    index < lines.length && lines[index].trim().startsWith("|");
    index++
  ) {
    const row = cells(lines[index]);
    const [id = "", area = "", kind = "", day = "", edge = "", plan = "", status = ""] = row;
    rows.push({ line: index + 1, cells: row.length, id, area, kind, day, edge, plan, status });
  }
  return rows;
}

/**
 * Checks the rows against the archived entries and against the rules of the
 * table: every entry has at least one row, row ids are unique and numbered
 * from 1 within their entry, a row of an archived entry carries that entry's
 * day, the kind, area and status are known values, and a merged row points at
 * a row that is not merged itself.
 *
 * @param {{ number: number; title: string; day: number | undefined }[]} entries
 * @param {{ line: number; cells: number; id: string; area: string; kind: string; day: string; edge: string; plan: string; status: string }[]} rows
 * @returns {string[]}
 */
export function checkDeferredTable(entries, rows) {
  const problems = [];
  entries.forEach((entry, index) => {
    if (entry.number !== index + 1) {
      problems.push(`archive entry ${String(index + 1)} is numbered E${String(entry.number)}`);
    }
  });
  const byEntry = new Map();
  const seen = new Set();
  for (const row of rows) {
    const where = `line ${String(row.line)} (${row.id || "no id"})`;
    if (row.cells !== TABLE_HEADER.length) {
      problems.push(
        `${where}: has ${String(row.cells)} cells, expected ${String(TABLE_HEADER.length)}`,
      );
      continue;
    }
    const id = ROW_ID.exec(row.id);
    if (id === null) {
      problems.push(`${where}: the id is not of the form E<entry>.<n>`);
      continue;
    }
    if (seen.has(row.id)) {
      problems.push(`${where}: the id is used twice`);
    }
    seen.add(row.id);
    const entryNumber = Number(id[1]);
    byEntry.set(entryNumber, [...(byEntry.get(entryNumber) ?? []), Number(id[2])]);
    if (!AREAS.includes(row.area)) {
      problems.push(`${where}: unknown area "${row.area}"`);
    }
    if (!KINDS.includes(row.kind)) {
      problems.push(`${where}: unknown kind "${row.kind}", expected one of ${KINDS.join(", ")}`);
    }
    if (!/^\d+$/.test(row.day)) {
      problems.push(`${where}: the day "${row.day}" is not a day number`);
    }
    if (row.edge.length === 0) {
      problems.push(`${where}: the edge is empty`);
    }
    if (!STATUS.test(row.status)) {
      problems.push(
        `${where}: the status "${row.status}" is not open, frozen, closed with a commit or merged into a row`,
      );
    }
    const entry = entries.find((candidate) => candidate.number === entryNumber);
    if (entry?.day !== undefined && Number(row.day) !== entry.day) {
      problems.push(
        `${where}: day ${row.day} differs from day ${String(entry.day)} of entry E${id[1]}`,
      );
    }
  }
  const statusOf = new Map(rows.map((row) => [row.id, row.status]));
  for (const row of rows) {
    const target = MERGED.exec(row.status)?.[1];
    if (target === undefined) {
      continue;
    }
    const where = `line ${String(row.line)} (${row.id})`;
    if (!statusOf.has(target)) {
      problems.push(`${where}: is merged into ${target}, which has no row`);
    } else if (MERGED.test(statusOf.get(target))) {
      problems.push(`${where}: is merged into ${target}, which is merged itself`);
    }
  }
  for (const entry of entries) {
    if (!byEntry.has(entry.number)) {
      problems.push(
        `entry E${String(entry.number).padStart(2, "0")} "${entry.title}" has no row in the table`,
      );
    }
  }
  for (const [entryNumber, numbers] of byEntry) {
    const sorted = [...numbers].sort((a, b) => a - b);
    if (sorted.some((number, index) => number !== index + 1)) {
      problems.push(
        `the rows of entry E${String(entryNumber).padStart(2, "0")} are not numbered 1 to ${String(sorted.length)}`,
      );
    }
  }
  return problems;
}

/**
 * The ids of the rows each day block of the backlog names, by day.
 *
 * @param {string} markdown
 * @returns {Map<number, Set<string>>}
 */
export function parseBacklogDays(markdown) {
  const days = new Map();
  let named;
  for (const line of markdown.split("\n")) {
    const heading = DAY_HEADING.exec(line);
    if (heading !== null) {
      named = new Set();
      days.set(Number(heading[1]), named);
    } else if (/^#{1,4} /.test(line)) {
      named = undefined;
    }
    for (const [, id] of line.matchAll(/`(E\d{2,}\.\d+)`/g)) {
      named?.add(id);
    }
  }
  return days;
}

/**
 * The last completed day the newest entry of the state file names.
 *
 * @param {string} markdown
 * @returns {number}
 */
export function lastCompletedDay(markdown) {
  const match = /^- \*\*Completed day:\*\* (\d+)$/m.exec(markdown);
  if (match === null) {
    throw new Error(`${STATE_FILE} names no completed day`);
  }
  return Number(match[1]);
}

/**
 * Checks the plans of the open rows. An open bug names the day that takes it
 * (`day N`) or the evidence still missing (`evidence: ...`). Any other open
 * row may also name what the owner has to do (`owner: ...`) or nothing (`-`).
 * A day must be one the backlog has, whose block names the row, and it must
 * not be over already.
 *
 * @param {{ line: number; id: string; kind: string; plan: string; status: string }[]} rows
 * @param {Map<number, Set<string>>} backlogDays
 * @param {number} completedDay
 * @returns {string[]}
 */
export function checkPlans(rows, backlogDays, completedDay) {
  const problems = [];
  for (const row of rows.filter((candidate) => candidate.status === "open")) {
    const where = `line ${String(row.line)} (${row.id})`;
    const day = PLAN_DAY.exec(row.plan);
    if (day !== null) {
      const number = Number(day[1]);
      if (number <= completedDay) {
        problems.push(`${where}: is open but its plan, ${row.plan}, is over`);
      } else if (backlogDays.get(number)?.has(row.id) !== true) {
        problems.push(`${where}: ${row.plan} of ${BACKLOG_FILE} does not name the row`);
      }
    } else if (row.kind === "bug" && !PLAN_EVIDENCE.test(row.plan)) {
      problems.push(
        `${where}: an open bug names neither the day that takes it nor the evidence still missing`,
      );
    } else if (row.plan !== "-" && !PLAN_EVIDENCE.test(row.plan) && !PLAN_OWNER.test(row.plan)) {
      problems.push(
        `${where}: the plan "${row.plan}" is not "day N", "evidence: ...", "owner: ..." or "-"`,
      );
    }
  }
  return problems;
}

/**
 * The commits named by the closed rows.
 *
 * @param {{ status: string }[]} rows
 * @returns {string[]}
 */
export function closingCommits(rows) {
  return rows.flatMap((row) => {
    const match = /^closed `([0-9a-f]{7,40})`$/.exec(row.status);
    return match === null ? [] : [match[1]];
  });
}

/**
 * Counts the archived entries and the table rows under `root` and checks
 * them with `checkDeferredTable` and `checkPlans`.
 *
 * @param {string} root
 * @returns {{ entries: number; rows: number; byStatus: Record<string, number>; openByKind: Record<string, number>; problems: string[] }}
 */
export function countDeferred(root) {
  const entries = parseArchiveEntries(readFileSync(path.join(root, ARCHIVE_FILE), "utf8"));
  const rows = parseTable(readFileSync(path.join(root, DEFERRED_FILE), "utf8"));
  const backlogDays = parseBacklogDays(readFileSync(path.join(root, BACKLOG_FILE), "utf8"));
  const completedDay = lastCompletedDay(readFileSync(path.join(root, STATE_FILE), "utf8"));
  const byStatus = { open: 0, frozen: 0, closed: 0, merged: 0 };
  const openByKind = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
  for (const row of rows) {
    const status = row.status.split(" ")[0];
    if (status in byStatus) {
      byStatus[status] += 1;
    }
    if (status === "open" && row.kind in openByKind) {
      openByKind[row.kind] += 1;
    }
  }
  return {
    entries: entries.length,
    rows: rows.length,
    byStatus,
    openByKind,
    problems: [
      ...checkDeferredTable(entries, rows),
      ...checkPlans(rows, backlogDays, completedDay),
    ],
  };
}
