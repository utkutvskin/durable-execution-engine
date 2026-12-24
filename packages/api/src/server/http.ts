import type { IncomingMessage, ServerResponse } from "node:http";
import { toErrorResult, type ErrorResult } from "../routes/errors.ts";
import type { Rejection } from "../quota-guard.ts";

/**
 * Raised for a request whose url cannot be read.
 */
export class MalformedRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MalformedRequestError";
  }
}

class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`the request body exceeds ${String(limit)} bytes`);
    this.name = "BodyTooLargeError";
  }
}

class BodyNotJsonError extends Error {
  constructor() {
    super("the request body is not valid JSON");
    this.name = "BodyNotJsonError";
  }
}

/**
 * Reads a JSON body of at most `limit` bytes; an empty one reads as `{}`.
 */
export async function readBody(request: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > limit) {
      throw new BodyTooLargeError(limit);
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim().length === 0) {
    return {};
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BodyNotJsonError();
  }
}

/**
 * The parameters of `path` under a route `template`, or undefined when it does
 * not match.
 */
export function matchPath(template: string, path: string): Record<string, string> | undefined {
  const templateParts = template.split("/");
  const pathParts = path.split("/");
  if (templateParts.length !== pathParts.length) {
    return undefined;
  }
  const params: Record<string, string> = {};
  for (const [index, part] of templateParts.entries()) {
    const actual = pathParts[index] ?? "";
    const parameter = /^\{(\w+)\}$/.exec(part);
    if (parameter?.[1] !== undefined) {
      try {
        params[parameter[1]] = decodeURIComponent(actual);
      } catch {
        throw new MalformedRequestError("the request path has a malformed percent encoding");
      }
    } else if (part !== actual) {
      return undefined;
    }
  }
  return params;
}

/**
 * The bearer token of the request, if it has one.
 */
export function bearerToken(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization;
  const match = header === undefined ? null : /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1];
}

/**
 * Answers with a JSON body.
 */
export function send(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "x-content-type-options": "nosniff",
    ...headers,
  });
  response.end(payload);
}

/**
 * Answers with the error body of the api.
 */
export function sendError(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
): void {
  send(response, status, { error: { code, message } });
}

/**
 * Answers a request the quota guard refused.
 */
export function sendRejection(response: ServerResponse, rejection: Rejection): void {
  send(
    response,
    rejection.status,
    { error: { code: rejection.code, message: rejection.message } },
    { "retry-after": String(rejection.retryAfterSeconds) },
  );
}

/**
 * Maps an error of a request to its response: unreadable requests here, errors
 * of the routes through `toErrorResult`.
 */
export function classifyFailure(error: unknown): ErrorResult {
  if (error instanceof BodyTooLargeError) {
    return {
      status: 413,
      body: { error: { code: "payload_too_large", message: error.message } },
    };
  }
  if (error instanceof BodyNotJsonError) {
    return { status: 400, body: { error: { code: "invalid_json", message: error.message } } };
  }
  if (error instanceof MalformedRequestError) {
    return {
      status: 400,
      body: { error: { code: "malformed_request", message: error.message } },
    };
  }
  return toErrorResult(error);
}
