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
const STATUS = /^(open|frozen|closed `[0-9a-f]{7,40}`)$/;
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
 * day, and the kind, area and status are known values.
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
        `${where}: the status "${row.status}" is not open, frozen or closed with a commit`,
      );
    }
    const entry = entries.find((candidate) => candidate.number === entryNumber);
    if (entry?.day !== undefined && Number(row.day) !== entry.day) {
      problems.push(
        `${where}: day ${row.day} differs from day ${String(entry.day)} of entry E${id[1]}`,
      );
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
 * them with `checkDeferredTable`.
 *
 * @param {string} root
 * @returns {{ entries: number; rows: number; byStatus: Record<string, number>; problems: string[] }}
 */
export function countDeferred(root) {
  const entries = parseArchiveEntries(readFileSync(path.join(root, ARCHIVE_FILE), "utf8"));
  const rows = parseTable(readFileSync(path.join(root, DEFERRED_FILE), "utf8"));
  const byStatus = { open: 0, frozen: 0, closed: 0 };
  for (const row of rows) {
    const status = row.status.split(" ")[0];
    if (status in byStatus) {
      byStatus[status] += 1;
    }
  }
  return {
    entries: entries.length,
    rows: rows.length,
    byStatus,
    problems: checkDeferredTable(entries, rows),
  };
}
