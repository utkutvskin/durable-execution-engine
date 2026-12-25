import type { ScheduleManager } from "../schedules/schedule-manager.ts";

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
