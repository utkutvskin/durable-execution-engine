import path from "node:path";
import { ARCHIVE_FILE, DEFERRED_FILE, countDeferred } from "./deferred-table-lib.mjs";

const root = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, ".."));
const { entries, rows, byStatus, openByKind, problems } = countDeferred(root);

process.stdout.write(
  `${String(entries)} entries in ${ARCHIVE_FILE}, ${String(rows)} rows in ${DEFERRED_FILE}: ` +
    `${String(byStatus.open)} open, ${String(byStatus.frozen)} frozen, ${String(byStatus.closed)} closed, ` +
    `${String(byStatus.merged)} merged\n` +
    `open rows: ${Object.entries(openByKind)
      .map(([kind, count]) => `${String(count)} ${kind}`)
      .join(", ")}\n`,
);
for (const problem of problems) {
  process.stderr.write(`${problem}\n`);
}
process.exitCode = problems.length === 0 ? 0 : 1;
