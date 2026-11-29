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
  /** Client ID of the MCP client app (e.g. Claude). Asgardeo sets aud/azp to it. */
  clientId: string | undefined;
  /** Token claim that carries group names. */
  groupsClaim: string;
  /** If set, the token must contain at least one of these groups. */
  requiredGroups: string[];
  /** URL advertised in WWW-Authenticate as resource_metadata. */
  metadataUrl: URL;
}

export interface BackendConfig {
  mode: "mock" | "live";
  baseUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  timeoutMs: number;
}

export interface Config {
  port: number;
  /** null when AUTH_DISABLED=true (local testing only). */
  auth: AuthConfig | null;
  backend: BackendConfig;
  /** Upper bound for the number of records a tool returns. */
  maxResults: number;
  /** Tool calls allowed per user per minute (0 = unlimited). */
  rateLimitPerMinute: number;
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

function loadAuth(env: Env): AuthConfig | null {
  if (str(env, "AUTH_DISABLED") === "true") return null;
  const context = "(or set AUTH_DISABLED=true for local testing only)";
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
    clientId: str(env, "ASGARDEO_CLIENT_ID"),
    groupsClaim: str(env, "GROUPS_CLAIM") ?? "groups",
    requiredGroups: list(str(env, "REQUIRED_GROUPS"), /,/),
    metadataUrl: metadataOverride
      ? httpsUrl("PROTECTED_RESOURCE_METADATA_URL", metadataOverride, isLocalhost(metadataOverride))
      : prefixedMetadataUrl(resource),
  };
}

function loadBackend(env: Env): BackendConfig {
  const mode = str(env, "BACKEND_MODE") ?? "mock";
  if (mode !== "mock" && mode !== "live") throw new ConfigError(`BACKEND_MODE must be "mock" or "live", got "${mode}"`);
  const timeoutMs = int(env, "BACKEND_TIMEOUT_MS", 15000, 1000, 120000);
  if (mode === "mock") {
    return { mode, baseUrl: "", tokenUrl: "", clientId: "", clientSecret: "", scopes: "", timeoutMs };
  }
  const context = "when BACKEND_MODE=live";
  const baseUrl = required(env, "BACKEND_BASE_URL", context).replace(/\/+$/, "");
  const tokenUrl = required(env, "BACKEND_TOKEN_URL", context);
  httpsUrl("BACKEND_BASE_URL", baseUrl, isLocalhost(baseUrl));
  httpsUrl("BACKEND_TOKEN_URL", tokenUrl, isLocalhost(tokenUrl));
  return {
    mode,
    baseUrl,
    tokenUrl,
    clientId: required(env, "BACKEND_CLIENT_ID", context),
    clientSecret: required(env, "BACKEND_CLIENT_SECRET", context),
    scopes: str(env, "BACKEND_SCOPES") ?? "",
    timeoutMs,
  };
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
  return {
    port: int(env, "PORT", 8080, 1, 65535),
    auth: loadAuth(env),
    backend: loadBackend(env),
    maxResults: int(env, "MAX_RESULTS", 50, 1, 200),
    rateLimitPerMinute: int(env, "RATE_LIMIT_PER_MINUTE", 60, 0, 10000),
  };
}
