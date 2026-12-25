/**
 * How to reach the api. `fetch` defaults to the global one. `now` (epoch
 * milliseconds) and `sleep` default to the system clock and exist so a test
 * can drive the waits.
 */
export interface ClientOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Raised when the api answers with an error status, or with an answer that
 * is not the json it documents. `code` is the api's error code.
 * `retryAfterMs` is the wait the api asked for with a `Retry-After` header,
 * when it sent one.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, code: string, message: string, retryAfterMs?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Sends one request to the api and resolves with its parsed json body.
 */
export type ApiCall = (
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) => Promise<unknown>;

interface ErrorBody {
  readonly error?: { readonly code?: string; readonly message?: string };
}

const BODY_PREVIEW_CHARS = 120;
const DEFAULT_RETRY_AFTER_MS = 1000;

function retryAfterMs(response: Response, now: number): number | undefined {
  const header = response.headers.get("retry-after");
  if (header === null) {
    return undefined;
  }
  if (/^\d+$/.test(header.trim())) {
    return Number(header) * 1000;
  }
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

function preview(text: string): string {
  const flat = text.replaceAll(/\s+/g, " ").trim();
  return flat.length > BODY_PREVIEW_CHARS ? `${flat.slice(0, BODY_PREVIEW_CHARS)}...` : flat;
}

/**
 * Resolves after `ms` milliseconds of the system clock.
 */
export function systemSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * How long to wait before repeating a request that failed with `error`, or
 * undefined when the api did not refuse it for its rate limit.
 */
export function rateLimitWaitMs(error: unknown): number | undefined {
  return error instanceof ApiError && error.status === 429
    ? (error.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS)
    : undefined;
}

/**
 * Creates the `ApiCall` every api client sends its requests through: a
 * bearer key on every request, and error answers turned into `ApiError`s
 * carrying the status, the api's error code and `Retry-After`.
 */
export function createApiCall(options: ClientOptions): ApiCall {
  const fetchImpl = options.fetch ?? fetch;
  const base = options.baseUrl.replace(/\/+$/, "");
  const now = options.now ?? Date.now;

  return async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<unknown> {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text === "" ? undefined : JSON.parse(text);
    } catch {
      const detail = text === "" ? "" : `: ${preview(text)}`;
      throw new ApiError(
        response.status,
        "invalid_response",
        response.ok
          ? `the api answered ${String(response.status)} with a body that is not json${detail}`
          : `the api answered ${String(response.status)} without a json error body${detail}`,
        retryAfterMs(response, now()),
      );
    }
    if (!response.ok) {
      const failure = (parsed ?? {}) as ErrorBody;
      throw new ApiError(
        response.status,
        failure.error?.code ?? "unknown",
        failure.error?.message ?? `the api answered ${String(response.status)}`,
        retryAfterMs(response, now()),
      );
    }
    return parsed;
  };
}
