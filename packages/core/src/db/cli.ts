import pg from "pg";
import { resolveDatabaseUrl } from "./env.ts";
import { migrateDown, migrateUp } from "./migrator.ts";

const { Pool } = pg;

async function main(): Promise<void> {
  const direction = process.argv[2];
  if (direction !== "up" && direction !== "down") {
    throw new Error(`usage: migrate <up|down>, received "${direction ?? ""}"`);
  }

  const pool = new Pool({ connectionString: resolveDatabaseUrl(process.env) });
  try {
    const applied = direction === "up" ? await migrateUp(pool) : await migrateDown(pool);
    const summary =
      applied.length === 0 ? `${direction}: nothing to do` : `${direction}: ${applied.join(", ")}`;
    process.stdout.write(`${summary}\n`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
});
