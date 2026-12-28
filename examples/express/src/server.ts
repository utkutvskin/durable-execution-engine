import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createPool, defaultMigrationsDir, migrateUp, type Pool } from "@dee/core";
import { startEngine } from "@dee/worker";
import { createApp, createShopTables } from "./app.ts";
import { createShopSteps, fulfilOrder } from "./workflow.ts";

/**
 * How `startShop` runs. `pool` points at the application's tables and stays
 * open when the shop stops. `port` 0 picks a free one.
 */
export interface ShopOptions {
  readonly pool: Pool;
  readonly engineSchema: string;
  readonly port: number;
  readonly pollIntervalMs?: number;
  readonly onError?: (error: unknown) => void;
}

/**
 * The running shop.
 */
export interface Shop {
  readonly url: string;
  /** Stops accepting requests, then drains the engine. */
  stop(): Promise<void>;
}

/**
 * Starts the app and an engine in one process on one database: it migrates
 * the engine into `engineSchema`, creates the application's table, starts a
 * worker and listens on localhost.
 */
export async function startShop(options: ShopOptions): Promise<Shop> {
  const { pool, engineSchema } = options;
  await migrateUp(pool, defaultMigrationsDir, { schema: engineSchema });
  await createShopTables(pool);
  const server = createApp({ pool, engineSchema }).listen(options.port, "127.0.0.1");
  await once(server, "listening");
  const enginePool = createPool(process.env, { schema: engineSchema });
  const engine = startEngine({
    pool: enginePool,
    workflows: [fulfilOrder],
    steps: createShopSteps(pool),
    ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    async stop(): Promise<void> {
      const closed = once(server, "close");
      server.close();
      server.closeIdleConnections();
      await closed;
      await engine.stop();
      await enginePool.end();
    },
  };
}
