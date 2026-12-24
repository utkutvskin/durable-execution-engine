import { z } from "zod";
import type { ApiKeyScope } from "../api-keys.ts";

/**
 * What a route handler produces: a status code and a JSON body.
 */
export interface RouteResult {
  readonly status: number;
  readonly body: unknown;
}

/**
 * A request after authentication, before schema validation.
 */
export interface RawRequest {
  readonly namespaceId: string;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: unknown;
}

/**
 * One response an operation can produce, as the OpenAPI document lists it.
 */
export interface ResponseSpec {
  readonly description: string;
  readonly schema?: z.ZodType;
}

/**
 * What the audit log records about a successful call. Fields left out
 * default to the caller's namespace, the first path parameter and the
 * request body.
 *
 * @experimental
 */
export interface AuditDescription {
  readonly namespace?: string | null;
  readonly target?: string | null;
  readonly details?: Readonly<Record<string, unknown>>;
}

/**
 * Marks a route as an admin or operator action: each successful call is
 * written to the audit log as `action`, described by `describe`.
 *
 * @experimental
 */
export interface AuditSpec {
  readonly action: string;
  readonly describe?: (request: RawRequest, result: RouteResult) => AuditDescription;
}

/**
 * An endpoint: its OpenAPI description and its handler in one place, so the
 * generated document cannot drift from what the server does. `scope` is the
 * weakest key scope that may call it.
 */
export interface Route {
  readonly method: "get" | "post";
  readonly path: string;
  readonly operationId: string;
  readonly summary: string;
  readonly scope: ApiKeyScope;
  readonly audit?: AuditSpec;
  readonly body?: z.ZodType;
  readonly query?: z.ZodObject;
  readonly headerParameters: readonly { name: string; description: string }[];
  readonly responses: Readonly<Record<number, ResponseSpec>>;
  execute(request: RawRequest): Promise<RouteResult>;
}

/**
 * The body of every error response.
 */
export const errorResponseSchema = z
  .object({
    error: z.object({
      code: z.string().meta({ description: "A stable machine readable error code." }),
      message: z.string(),
      details: z.unknown().optional(),
    }),
  })
  .meta({ id: "ErrorResponse" });

/**
 * An error response of `description`, for a route's response table.
 */
export const errorResponse = (description: string): ResponseSpec => ({
  description,
  schema: errorResponseSchema,
});

/**
 * The errors every authenticated route can answer.
 */
export const commonErrors = {
  400: errorResponse("The request is malformed."),
  401: errorResponse("The api key is missing, unknown, revoked or expired."),
  403: errorResponse("The api key's scope does not allow this endpoint."),
  429: errorResponse(
    "The namespace exceeded its rate limit or a quota. The Retry-After header gives the wait in seconds.",
  ),
  503: errorResponse(
    "The task queue is overloaded and admits no new work. The Retry-After header gives the wait in seconds.",
  ),
} as const;

/**
 * What `defineRoute` takes. `scope` defaults to `read` for a get and to
 * `operate` for a post.
 */
export interface RouteDefinition<TBody, TQuery> {
  readonly method: "get" | "post";
  readonly path: string;
  readonly operationId: string;
  readonly summary: string;
  readonly scope?: ApiKeyScope;
  readonly audit?: AuditSpec;
  readonly body?: z.ZodType<TBody>;
  readonly query?: z.ZodObject & z.ZodType<TQuery>;
  readonly headerParameters?: readonly { name: string; description: string }[];
  readonly responses: Readonly<Record<number, ResponseSpec>>;
  readonly handle: (
    request: RawRequest & { readonly parsedBody: TBody; readonly parsedQuery: TQuery },
  ) => Promise<RouteResult>;
}

/**
 * Turns a definition into a `Route` that validates its body and query
 * before calling `handle`.
 */
export function defineRoute<TBody = undefined, TQuery = undefined>(
  definition: RouteDefinition<TBody, TQuery>,
): Route {
  const { handle, body, query, headerParameters, scope, audit, ...description } = definition;
  return {
    ...description,
    scope: scope ?? (description.method === "get" ? "read" : "operate"),
    ...(audit === undefined ? {} : { audit }),
    ...(body === undefined ? {} : { body }),
    ...(query === undefined ? {} : { query }),
    headerParameters: headerParameters ?? [],
    async execute(request: RawRequest): Promise<RouteResult> {
      const parsedBody = (body === undefined ? undefined : body.parse(request.body)) as TBody;
      const parsedQuery = (query === undefined ? undefined : query.parse(request.query)) as TQuery;
      return handle({ ...request, parsedBody, parsedQuery });
    },
  };
}
