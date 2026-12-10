// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

// Reads and validates all configuration from environment variables.
// The server refuses to start on an invalid or incomplete configuration.

export interface AuthConfig {
  /** Asgardeo organization base URL, e.g. https://api.asgardeo.io/t/<org> (no trailing slash). */
  asgardeoBaseUrl: string;
  /** Token issuer (`iss`): <asgardeoBaseUrl>/oauth2/token. */
  issuer: string;
  /** Asgardeo JWKS URL: <asgardeoBaseUrl>/oauth2/jwks. */
  jwksUrl: URL;
  /** Public MCP URL; also the MCP server identifier in Asgardeo. */
  resource: URL;
  /** Scopes every token must carry. */
  requiredScopes: string[];
  /**
   * Client ID of the MCP client app (the Claude connector). Every token's azp (or client_id) must
   * equal it, so tokens issued to any other Asgardeo app are rejected even if their aud matches.
   */
  clientId: string;
  /** Token claim that carries group names. */
  groupsClaim: string;
  /** If set, the token must contain at least one of these groups. */
  requiredGroups: string[];
  /** URL advertised in WWW-Authenticate as resource_metadata. */
  metadataUrl: URL;
}

export interface BackendConfig {
  baseUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  timeoutMs: number;
  /**
   * Prefix for entity-service routes: "" for the integration-user routes, "/as-user" in user mode.
   * In user mode every request must carry the user's Salesforce token (X-Salesforce-Token).
   */
  pathPrefix: string;
  requireSalesforceToken: boolean;
}

/** Salesforce OAuth 2.0 token exchange (SF_AUTH_MODE=user). */
export interface SalesforceConfig {
  /** https://<my-domain>.my.salesforce.com/services/oauth2/token (sandbox: <my-domain>--<sandbox>.sandbox.my.salesforce.com). */
  tokenUrl: string;
  /** External Client App consumer key and secret. */
  clientId: string;
  clientSecret: string;
  /** RFC 8693 subject_token_type URN for the Asgardeo access token. */
  subjectTokenType: string;
  scope: string;
  /** How long an exchanged Salesforce token is reused per user, in seconds. */
  tokenTtlSeconds: number;
  timeoutMs: number;
}

export type SalesforceAuthMode = "integration" | "user";

export interface Config {
  port: number;
  auth: AuthConfig;
  backend: BackendConfig;
  /**
   * integration: the entity service reads Salesforce as its integration user (current behaviour).
   * user: the server exchanges each user's Asgardeo token for that user's Salesforce token, and the
   * entity service reads Salesforce as that user (/as-user routes). There is no fallback between them.
   */
  salesforceAuthMode: SalesforceAuthMode;
  /** Set only in user mode. */
  salesforce: SalesforceConfig | undefined;
  /** Upper bound for the number of records a tool returns. */
  maxResults: number;
  /** Tool calls allowed per user per minute (0 = unlimited). */
  rateLimitPerMinute: number;
  /** Tool calls allowed per user per UTC day (0 = unlimited). Counted per replica. */
  dailyCallLimit: number;
  /**
   * Browser origins allowed to call the MCP endpoint. Requests without an Origin header
   * (server-to-server, e.g. Claude's connector backend) are always allowed; any other Origin gets 403.
   */
  allowedOrigins: string[];
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

function str(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function required(env: Env, name: string, context: string): string {
  const value = str(env, name);
  if (!value) throw new ConfigError(`${name} is required ${context}`);
  return value;
}

function int(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = str(env, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
  }
  return value;
}

function httpsUrl(name: string, value: string, allowHttp: boolean): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${name} is not a valid URL: "${value}"`);
  }
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    throw new ConfigError(`${name} must use https: "${value}"`);
  }
  return url;
}

function list(value: string | undefined, separator: RegExp): string[] {
  return (value ?? "").split(separator).map((s) => s.trim()).filter(Boolean);
}

/** Standard RFC 9728 location: https://host/.well-known/oauth-protected-resource/<resource path>. */
export function standardMetadataUrl(resource: URL): URL {
  const path = resource.pathname === "/" ? "" : resource.pathname.replace(/\/$/, "");
  return new URL(`/.well-known/oauth-protected-resource${path}`, resource.origin);
}

/** Location under the resource's own path prefix, reachable through a path-prefix gateway route. */
export function prefixedMetadataUrl(resource: URL): URL {
  return new URL(".well-known/oauth-protected-resource", resource);
}

function loadAuth(env: Env): AuthConfig {
  const context = "(Asgardeo authentication)";
  // http is accepted only for localhost (tests and local development).
  const base = required(env, "ASGARDEO_BASE_URL", context).replace(/\/+$/, "");
  const baseUrl = httpsUrl("ASGARDEO_BASE_URL", base, isLocalhost(base));
  if (/\/oauth2(\/|$)/.test(baseUrl.pathname)) {
    throw new ConfigError("ASGARDEO_BASE_URL must be the organization URL (https://api.asgardeo.io/t/<org>), without /oauth2/...");
  }
  const resourceRaw = required(env, "MCP_RESOURCE", context);
  const resource = httpsUrl("MCP_RESOURCE", resourceRaw, isLocalhost(resourceRaw));
  if (resource.hash || resource.search) throw new ConfigError("MCP_RESOURCE must not contain a query or fragment");
  const requiredScopes = list(required(env, "MCP_SCOPE", context), /\s+/);
  const metadataOverride = str(env, "PROTECTED_RESOURCE_METADATA_URL");
  return {
    asgardeoBaseUrl: base,
    issuer: `${base}/oauth2/token`,
    jwksUrl: new URL(`${base}/oauth2/jwks`),
    resource,
    requiredScopes,
    clientId: required(env, "ASGARDEO_CLIENT_ID", context),
    groupsClaim: str(env, "GROUPS_CLAIM") ?? "groups",
    requiredGroups: list(str(env, "REQUIRED_GROUPS"), /,/),
    metadataUrl: metadataOverride
      ? httpsUrl("PROTECTED_RESOURCE_METADATA_URL", metadataOverride, isLocalhost(metadataOverride))
      : prefixedMetadataUrl(resource),
  };
}

const SUBJECT_TOKEN_TYPES: Record<string, string> = {
  jwt: "urn:ietf:params:oauth:token-type:jwt",
  access_token: "urn:ietf:params:oauth:token-type:access_token",
};

function loadSalesforceAuthMode(env: Env): SalesforceAuthMode {
  const mode = str(env, "SF_AUTH_MODE") ?? "integration";
  if (mode !== "integration" && mode !== "user") {
    throw new ConfigError(`SF_AUTH_MODE must be "integration" or "user", got "${mode}"`);
  }
  return mode;
}

function loadSalesforce(env: Env): SalesforceConfig {
  const context = "when SF_AUTH_MODE=user (Salesforce token exchange)";
  const tokenUrl = required(env, "SF_TOKEN_URL", context);
  const url = httpsUrl("SF_TOKEN_URL", tokenUrl, isLocalhost(tokenUrl));
  if (!url.pathname.endsWith("/services/oauth2/token")) {
    throw new ConfigError(`SF_TOKEN_URL must end with /services/oauth2/token: "${tokenUrl}"`);
  }
  const typeName = str(env, "SF_SUBJECT_TOKEN_TYPE") ?? "jwt";
  const subjectTokenType = SUBJECT_TOKEN_TYPES[typeName];
  if (!subjectTokenType) throw new ConfigError(`SF_SUBJECT_TOKEN_TYPE must be "jwt" or "access_token", got "${typeName}"`);
  return {
    tokenUrl,
    clientId: required(env, "SF_CLIENT_ID", context),
    clientSecret: required(env, "SF_CLIENT_SECRET", context),
    subjectTokenType,
    scope: str(env, "SF_SCOPE") ?? "api",
    // At most 30 minutes, so a deactivated Salesforce user or a removed app assignment takes effect quickly.
    tokenTtlSeconds: int(env, "SF_TOKEN_TTL_SECONDS", 600, 60, 1800),
    timeoutMs: int(env, "SF_TIMEOUT_MS", 10000, 1000, 60000),
  };
}

function loadBackend(env: Env, mode: SalesforceAuthMode): BackendConfig {
  const timeoutMs = int(env, "BACKEND_TIMEOUT_MS", 15000, 1000, 120000);
  const context = "(sales entity service)";
  const baseUrl = required(env, "BACKEND_BASE_URL", context).replace(/\/+$/, "");
  const tokenUrl = required(env, "BACKEND_TOKEN_URL", context);
  httpsUrl("BACKEND_BASE_URL", baseUrl, isLocalhost(baseUrl));
  httpsUrl("BACKEND_TOKEN_URL", tokenUrl, isLocalhost(tokenUrl));
  return {
    baseUrl,
    tokenUrl,
    clientId: required(env, "BACKEND_CLIENT_ID", context),
    clientSecret: required(env, "BACKEND_CLIENT_SECRET", context),
    scopes: str(env, "BACKEND_SCOPES") ?? "",
    timeoutMs,
    pathPrefix: mode === "user" ? "/as-user" : "",
    requireSalesforceToken: mode === "user",
  };
}

function loadAllowedOrigins(env: Env): string[] {
  return list(str(env, "ALLOWED_ORIGINS"), /,/).map((value) => {
    let origin: string;
    try {
      origin = new URL(value).origin;
    } catch {
      throw new ConfigError(`ALLOWED_ORIGINS has an invalid origin: "${value}"`);
    }
    if (origin !== value.replace(/\/$/, "")) {
      throw new ConfigError(`ALLOWED_ORIGINS entries must be origins (scheme://host[:port]), got "${value}"`);
    }
    return origin;
  });
}

function isLocalhost(value: string): boolean {
  try {
    const host = new URL(value).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function loadConfig(env: Env = process.env): Config {
  const salesforceAuthMode = loadSalesforceAuthMode(env);
  const auth = loadAuth(env);
  return {
    port: int(env, "PORT", 8080, 1, 65535),
    auth,
    backend: loadBackend(env, salesforceAuthMode),
    salesforceAuthMode,
    salesforce: salesforceAuthMode === "user" ? loadSalesforce(env) : undefined,
    maxResults: int(env, "MAX_RESULTS", 100, 1, 200),
    rateLimitPerMinute: int(env, "RATE_LIMIT_PER_MINUTE", 20, 0, 10000),
    dailyCallLimit: int(env, "DAILY_CALL_LIMIT", 100, 0, 100000),
    allowedOrigins: loadAllowedOrigins(env),
  };
}
