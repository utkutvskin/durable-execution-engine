import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApiKeyStore, AuthenticatedNamespace } from "../api-keys.ts";
import { bearerToken, send } from "./http.ts";

const DEFAULT_AUTH_MAX_FAILURES = 20;
const DEFAULT_AUTH_WINDOW_MS = 60_000;
const MAX_TRACKED_ADDRESSES = 10_000;
const UNAUTHORIZED_BODY = {
  error: { code: "unauthorized", message: "a valid bearer api key is required" },
};

interface FailureWindow {
  count: number;
  resetAt: number;
}

/**
 * Options for `createAuthGate`. After `maxFailures` requests with missing or
 * wrong credentials within `windowMs` an address is refused until the window
 * ends.
 */
export interface AuthGateOptions {
  readonly nowMs: () => number;
  readonly maxFailures?: number | undefined;
  readonly windowMs?: number | undefined;
}

/**
 * Checks credentials and throttles the addresses that keep sending wrong ones.
 * Each method answers the request itself when it refuses it.
 */
export interface AuthGate {
  /** The namespace of the request's api key; undefined when the request was refused. */
  authenticate(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<AuthenticatedNamespace | undefined>;
  /** Refuses a request whose credentials another check found wrong. */
  refuse(request: IncomingMessage, response: ServerResponse): void;
}

/**
 * Creates an `AuthGate` over `apiKeys`.
 */
export function createAuthGate(
  apiKeys: Pick<ApiKeyStore, "authenticate">,
  options: AuthGateOptions,
): AuthGate {
  const { nowMs } = options;
  const maxAuthFailures = options.maxFailures ?? DEFAULT_AUTH_MAX_FAILURES;
  const authWindowMs = options.windowMs ?? DEFAULT_AUTH_WINDOW_MS;
  const failures = new Map<string, FailureWindow>();

  function addressOf(request: IncomingMessage): string {
    return request.socket.remoteAddress ?? "unknown";
  }

  function retryAfterSecondsFor(window: FailureWindow): number {
    return Math.max(1, Math.ceil((window.resetAt - nowMs()) / 1000));
  }

  function rejectIfThrottled(request: IncomingMessage, response: ServerResponse): boolean {
    const window = failures.get(addressOf(request));
    if (window === undefined || nowMs() >= window.resetAt || window.count < maxAuthFailures) {
      return false;
    }
    send(
      response,
      429,
      {
        error: {
          code: "too_many_failed_requests",
          message: "too many requests with missing or wrong credentials from this address",
        },
      },
      { "retry-after": String(retryAfterSecondsFor(window)) },
    );
    return true;
  }

  function recordFailure(request: IncomingMessage): void {
    const address = addressOf(request);
    const now = nowMs();
    const existing = failures.get(address);
    if (existing !== undefined && now < existing.resetAt) {
      existing.count += 1;
      return;
    }
    if (failures.size >= MAX_TRACKED_ADDRESSES) {
      for (const [key, window] of failures) {
        if (now >= window.resetAt) {
          failures.delete(key);
        }
      }
      const oldest = failures.keys().next();
      if (failures.size >= MAX_TRACKED_ADDRESSES && oldest.done !== true) {
        failures.delete(oldest.value);
      }
    }
    failures.set(address, { count: 1, resetAt: now + authWindowMs });
  }

  function sendUnauthorized(request: IncomingMessage, response: ServerResponse): void {
    recordFailure(request);
    send(response, 401, UNAUTHORIZED_BODY, { "www-authenticate": 'Bearer realm="dee"' });
  }

  return {
    async authenticate(request, response) {
      if (rejectIfThrottled(request, response)) {
        return undefined;
      }
      const token = bearerToken(request);
      const identity = token === undefined ? undefined : await apiKeys.authenticate(token);
      if (identity === undefined) {
        sendUnauthorized(request, response);
      }
      return identity;
    },

    refuse(request, response) {
      if (!rejectIfThrottled(request, response)) {
        sendUnauthorized(request, response);
      }
    },
  };
}
