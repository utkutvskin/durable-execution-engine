import type { Route } from "./routes/route.ts";
import type { RunService } from "./run-service.ts";
import { createCodecRoutes } from "./routes/codec-routes.ts";
import { createRunRoutes } from "./routes/run-routes.ts";
import { createInteractionRoutes } from "./routes/interaction-routes.ts";
import { createEventRoutes } from "./routes/event-routes.ts";
import { createResetRoutes } from "./routes/reset-routes.ts";
import { createBatchRoutes } from "./routes/batch-routes.ts";
import { createRecoveryRoutes } from "./routes/recovery-routes.ts";
import { createPauseRoutes } from "./routes/pause-routes.ts";
import { createScheduleRoutes } from "./routes/schedule-routes.ts";

/**
 * Builds the route table over `service`. Every handler reads the caller's
 * namespace from the authenticated request and passes it down; none reads a
 * namespace from the request body or query.
 */
export function createRoutes(service: RunService): readonly Route[] {
  return [
    ...createCodecRoutes(service),
    ...createRunRoutes(service),
    ...createInteractionRoutes(service),
    ...createEventRoutes(service),
    ...createResetRoutes(service),
    ...createBatchRoutes(service),
    ...createRecoveryRoutes(service),
    ...createPauseRoutes(service),
    ...createScheduleRoutes(service),
  ];
}
