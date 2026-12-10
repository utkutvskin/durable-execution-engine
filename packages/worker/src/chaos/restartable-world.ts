import { startScratchPostgres, type ScratchPostgres } from "./scratch-postgres.ts";
import { createChaosWorld, type ChaosWorld } from "./world.ts";

/**
 * A chaos world on a Postgres server of its own, which a scenario may stop
 * and start. `env` reaches that server; `errors` collects what the world's
 * own pool survived while the server was down.
 */
export interface RestartableWorld {
  readonly world: ChaosWorld;
  readonly server: ScratchPostgres;
  readonly env: { readonly DATABASE_URL: string };
  readonly errors: readonly Error[];
}

let shared: Promise<RestartableWorld> | undefined;

async function create(): Promise<RestartableWorld> {
  const server = await startScratchPostgres();
  const env = { DATABASE_URL: server.url };
  const world = await createChaosWorld(env);
  const errors: Error[] = [];
  world.database.pool.on("error", (error) => {
    errors.push(error);
  });
  return { world, server, env, errors };
}

/**
 * Returns the restartable world of this process, starting its server and
 * migrating its schema on the first call.
 */
export function restartableWorld(): Promise<RestartableWorld> {
  shared ??= create();
  return shared;
}

/**
 * Drops the restartable world's schema and deletes its server, if one was
 * started. A later `restartableWorld` starts a new one.
 */
export async function closeRestartableWorld(): Promise<void> {
  const current = shared;
  shared = undefined;
  if (current === undefined) {
    return;
  }
  const { world, server } = await current;
  if (!server.running) {
    await server.start();
  }
  await world.database.close();
  await server.close();
}
