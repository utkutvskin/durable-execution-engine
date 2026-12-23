/**
 * The package name as declared in `package.json`, used by workspace
 * resolution tests to confirm this package is wired up correctly.
 */
export const packageName = "@dee/api";

export {
  API_KEY_SCOPES,
  InvalidApiKeyError,
  NamespaceNotFoundError,
  createApiKeyStore,
} from "./api-keys.ts";
export type {
  ApiKeyDescription,
  ApiKeyScope,
  ApiKeyStore,
  ApiKeyStoreOptions,
  AuthenticatedNamespace,
  IssueKeyOptions,
  IssuedApiKey,
  NamespaceSummary,
} from "./api-keys.ts";
export type { JsonObject } from "./openapi.ts";
export { createApiServer } from "./server.ts";
export type { ApiOptions, ApiServer, SideHandler } from "./server.ts";
