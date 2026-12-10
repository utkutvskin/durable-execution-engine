import type { Pool } from "@dee/core";

/**
 * The bugs a chaos run can plant to prove that a scenario catches them.
 * `ack-skips-lease-check` makes `TaskQueue.ack` complete a leased task
 * whatever lease token it is given, so a delivery that lost its lease can
 * still ack the task another delivery holds.
 */
export const PLANTED_BUGS = ["ack-skips-lease-check"] as const;

/**
 * One of the values of `PLANTED_BUGS`.
 */
export type PlantedBug = (typeof PLANTED_BUGS)[number];

const ACK_STATEMENT = /set state = 'COMPLETED'[\s\S]*from unnest/;
const ACK_LEASE_CHECK = "tasks.lease_token = settled.lease_token";

/**
 * Returns `value` when it names a planted bug, `undefined` otherwise.
 */
export function parsePlantedBug(value: string | undefined): PlantedBug | undefined {
  return PLANTED_BUGS.find((bug) => bug === value);
}

function skipAckLeaseCheck(sql: string): string | undefined {
  if (!ACK_STATEMENT.test(sql) || !sql.includes(ACK_LEASE_CHECK)) {
    return undefined;
  }
  return sql.replace(ACK_LEASE_CHECK, "true");
}

type Rewrite = (sql: string) => string | undefined;

const REWRITES: Readonly<Record<PlantedBug, Rewrite>> = {
  "ack-skips-lease-check": skipAckLeaseCheck,
};

function rewriteArgument(argument: unknown, rewrite: Rewrite, onPlanted: () => void): unknown {
  if (typeof argument === "string") {
    const planted = rewrite(argument);
    if (planted === undefined) {
      return argument;
    }
    onPlanted();
    return planted;
  }
  if (typeof argument === "object" && argument !== null && "text" in argument) {
    const text: unknown = argument.text;
    const planted = typeof text === "string" ? rewrite(text) : undefined;
    if (planted === undefined) {
      return argument;
    }
    onPlanted();
    return { ...argument, text: planted };
  }
  return argument;
}

function withPlantedQueries<T extends object>(
  target: T,
  rewrite: Rewrite,
  onPlanted: () => void,
): T {
  return new Proxy(target, {
    get(object, property): unknown {
      const value: unknown = Reflect.get(object, property, object);
      if (property !== "query" || typeof value !== "function") {
        return typeof value === "function" ? (value as () => unknown).bind(object) : value;
      }
      return (...args: unknown[]): unknown =>
        (value as (...inner: unknown[]) => unknown).apply(object, [
          rewriteArgument(args[0], rewrite, onPlanted),
          ...args.slice(1),
        ]);
    },
  });
}

/**
 * Wraps `pool` so the statements `bug` concerns run in their broken form, on
 * the pool and on every client taken from it. Nothing in the engine changes:
 * the bug lives only in the SQL text that reaches Postgres. `onPlanted` is
 * called each time a statement was rewritten.
 */
export function plantBug(
  pool: Pool,
  bug: PlantedBug,
  onPlanted: () => void = () => undefined,
): Pool {
  return new Proxy(pool, {
    get(target, property): unknown {
      const value: unknown = Reflect.get(target, property, target);
      if (property === "query") {
        const planted = withPlantedQueries(target, REWRITES[bug], onPlanted);
        return (...args: Parameters<Pool["query"]>): unknown =>
          (planted.query as (...inner: unknown[]) => unknown)(...args);
      }
      if (property === "connect") {
        return async (...args: unknown[]): Promise<unknown> => {
          const client = await (value as (...inner: unknown[]) => Promise<object>).apply(
            target,
            args,
          );
          return withPlantedQueries(client, REWRITES[bug], onPlanted);
        };
      }
      return typeof value === "function" ? (value as () => unknown).bind(target) : value;
    },
  });
}
