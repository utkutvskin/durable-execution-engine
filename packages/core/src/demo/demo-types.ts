import type { ScheduleManager } from "../schedules/schedule-manager.ts";

/**
 * A run as the api reports it, as far as an example scenario reads it.
 *
 * @experimental
 */
export interface DemoRunSnapshot {
  readonly runId: string;
  readonly workflowType: string;
  readonly status: string;
  readonly startedAt: string;
  readonly closedAt: string | null;
  readonly input?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly name: string; readonly message: string } | null;
}

/**
 * The client surface an example scenario drives runs with. The `wf` run
 * client satisfies it.
 *
 * @experimental
 */
export interface DemoRunClient {
  start(workflowType: string, input?: unknown, idempotencyKey?: string): Promise<string>;
  signal(runId: string, name: string, payload?: unknown): Promise<void>;
  cancel(runId: string, reason?: string): Promise<void>;
  describe(runId: string): Promise<DemoRunSnapshot>;
  waitForClose(
    runId: string,
    options?: { readonly timeoutMs?: number; readonly pollMs?: number },
  ): Promise<DemoRunSnapshot>;
}

/**
 * Where a bundled example finds the api, and the key it uses: what
 * `createClient` of `@dee/client` takes.
 *
 * @experimental
 */
export interface DemoApi {
  readonly baseUrl: string;
  readonly apiKey: string;
}

/**
 * What a bundled example's scenarios get to work with.
 *
 * @experimental
 */
export interface DemoContext {
  readonly api: DemoApi;
  readonly client: DemoRunClient;
  readonly schedules: ScheduleManager;
  readonly namespaceId: string;
  readonly log: (line: string) => void;
}

/**
 * What a scenario run reports: whether every scenario ended as expected and,
 * when not, what went wrong.
 *
 * @experimental
 */
export interface DemoReport {
  readonly ok: boolean;
  readonly problem?: string;
}
