import { createPool } from "@dee/core";
import { createIsolatedDatabase } from "../../../core/src/db/test-harness.ts";
import { formatEmptyPollMarkdown, measureEmptyPolls } from "./empty-poll.ts";

const polls = Number(process.env["BENCH_EMPTY_POLL_POLLS"] ?? "500");
const database = await createIsolatedDatabase();
const pool = createPool(process.env, { schema: database.schema, max: 2 });
try {
  const rows = await measureEmptyPolls({
    pool,
    queueName: "empty-poll",
    namespaceCounts: [10, 100, 1_000],
    polls,
  });
  process.stdout.write(formatEmptyPollMarkdown(rows));
} finally {
  await pool.end();
  await database.close();
}
