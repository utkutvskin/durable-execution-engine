import { once } from "node:events";
import { createPool } from "@dee/core";
import { startShop } from "./server.ts";

const pool = createPool(process.env);
const shop = await startShop({
  pool,
  engineSchema: "shop_engine",
  port: Number(process.env["PORT"] ?? 3000),
  onError: (error) => {
    process.stderr.write(`engine error: ${String(error)}\n`);
  },
});
process.stdout.write(`the shop listens on ${shop.url}\n`);
await Promise.race([once(process, "SIGINT"), once(process, "SIGTERM")]);
await shop.stop();
await pool.end();
