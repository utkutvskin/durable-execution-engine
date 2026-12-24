import type { Pool, ClockSource } from "@dee/core";
import { createPostgresEventStore, type EventStore } from "@dee/core/internal";
import { DEFAULT_READ_YOUR_WRITES_MS } from "./contract.ts";

const MAX_REMEMBERED_WRITES = 10_000;

/**
 * A database a run is read from, with its event store.
 */
export interface Reader {
  readonly db: Pool;
  readonly events: EventStore;
}

/**
 * The key a write to a run is remembered under.
 */
export function runKey(runId: string): string {
  return `run:${runId}`;
}

/**
 * The key a start in a namespace is remembered under.
 */
export function namespaceKey(namespaceId: string): string {
  return `namespace:${namespaceId}`;
}

/**
 * Options for `createReadRouter`. Without `readPool` every read goes to the
 * primary.
 */
export interface ReadRouterOptions {
  readonly clock: ClockSource;
  readonly readPool?: Pool | undefined;
  readonly readYourWritesMs?: number | undefined;
}

/**
 * Decides per read whether the replica or the primary answers. A key passed to
 * `remember` is read from the primary for `readYourWritesMs`, and a row the
 * replica does not have yet is read from the primary.
 */
export interface ReadRouter {
  remember(...keys: readonly string[]): void;
  /** The pool that lists what was written under `key`. */
  poolFor(key: string): Pool;
  readThrough<T>(
    key: string,
    read: (reader: Reader) => Promise<T | undefined>,
    missing: () => Error,
  ): Promise<T>;
}

/**
 * Creates a `ReadRouter` over the primary `pool` and an optional replica.
 */
export function createReadRouter(pool: Pool, options: ReadRouterOptions): ReadRouter {
  const { clock, readPool } = options;
  const readYourWritesMs = options.readYourWritesMs ?? DEFAULT_READ_YOUR_WRITES_MS;
  const primary: Reader = { db: pool, events: createPostgresEventStore(pool) };
  const replica: Reader | undefined =
    readPool === undefined
      ? undefined
      : { db: readPool, events: createPostgresEventStore(readPool) };
  const recentWrites = new Map<string, number>();

  function remember(...keys: readonly string[]): void {
    if (replica === undefined) {
      return;
    }
    const until = clock.now().getTime() + readYourWritesMs;
    for (const key of keys) {
      recentWrites.delete(key);
      recentWrites.set(key, until);
    }
    for (const oldest of recentWrites.keys()) {
      if (recentWrites.size <= MAX_REMEMBERED_WRITES) {
        break;
      }
      recentWrites.delete(oldest);
    }
  }

  function writtenRecently(key: string): boolean {
    const until = recentWrites.get(key);
    if (until === undefined) {
      return false;
    }
    if (until <= clock.now().getTime()) {
      recentWrites.delete(key);
      return false;
    }
    return true;
  }

  function replicaFor(key: string): Reader | undefined {
    return replica === undefined || writtenRecently(key) ? undefined : replica;
  }

  return {
    remember,

    poolFor: (key) => (replicaFor(key) ?? primary).db,

    async readThrough(key, read, missing) {
      const reader = replicaFor(key);
      if (reader !== undefined) {
        const found = await read(reader);
        if (found !== undefined) {
          return found;
        }
      }
      const fromPrimary = await read(primary);
      if (fromPrimary === undefined) {
        throw missing();
      }
      return fromPrimary;
    },
  };
}
