// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

// OAuth for the MCP endpoint: protected-resource metadata (RFC 9728) and validation of
// Asgardeo access tokens (JWT) on every request.

import { createHash } from "node:crypto";
import type { RequestHandler, Router } from "express";
import express from "express";
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload } from "jose";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { type AuthConfig, prefixedMetadataUrl, standardMetadataUrl } from "./config.js";
import { log } from "./log.js";

/** The signed-in user, taken from validated token claims. Attached to AuthInfo.extra.user. */
export interface UserIdentity {
  /** Raw subject; used for per-user rate limiting, never logged. */
  sub: string;
  /** Loggable, non-PII user reference: the Asgardeo user ID, or a hash if sub is not an opaque ID. */
  userRef: string;
  /** Loggable token reference: jti, or a hash of the token. Links all calls made with one token. */
  tokenId: string;
  /** OAuth client the token was issued to (azp / client_id). */
  clientId: string | undefined;
  groups: string[];
}

const OPAQUE_ID = /^[A-Za-z0-9._:-]{8,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Non-PII reference to a user for logs. Asgardeo's sub is the user ID (a UUID) by default, which
 * is kept as is so it can be looked up in the Asgardeo console. If the app's subject attribute is
 * set to email or username, the value is hashed instead.
 */
export function userRef(sub: string): string {
  return UUID.test(sub) ? sub : `h:${createHash("sha256").update(sub).digest("hex").slice(0, 16)}`;
}

/** Non-secret reference to an access token for logs: its jti, or a hash of the token. */
function tokenRef(payload: JWTPayload, token: string): string {
  const jti = payload.jti;
  return typeof jti === "string" && OPAQUE_ID.test(jti)
    ? jti
    : `h:${createHash("sha256").update(token).digest("hex").slice(0, 16)}`;
}

function claimString(payload: JWTPayload, name: string): string | undefined {
  const value = payload[name];
  return typeof value === "string" && value ? value : undefined;
}

function claimList(payload: JWTPayload, name: string): string[] {
  const value = payload[name];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value === "string") return value.split(/[\s,]+/).filter(Boolean);
  return [];
}

/** Router serving the protected-resource metadata on every path a client or gateway may use. */
export function metadataRouter(auth: AuthConfig): Router {
  const router = express.Router();
  const paths = [...new Set([
    "/.well-known/oauth-protected-resource",
    standardMetadataUrl(auth.resource).pathname,
    prefixedMetadataUrl(auth.resource).pathname,
    auth.metadataUrl.pathname,
  ])];
  const body = {
    resource: auth.resource.href,
    authorization_servers: [auth.issuer],
    scopes_supported: auth.requiredScopes,
    bearer_methods_supported: ["header"],
    resource_name: "Sales MCP",
  };
  router.get(paths, (_req, res) => {
    res.set("Cache-Control", "public, max-age=300").json(body);
  });
  return router;
}

/** Express middleware that rejects requests without a valid token and sets req.auth for the MCP SDK. */
export function requireToken(auth: AuthConfig): RequestHandler {
  const jwks = createRemoteJWKSet(auth.jwksUrl, { cacheMaxAge: 10 * 60 * 1000, timeoutDuration: 5000 });
  const scopeParam = auth.requiredScopes.length ? `, scope="${auth.requiredScopes.join(" ")}"` : "";
  const challenge = `Bearer resource_metadata="${auth.metadataUrl.href}"${scopeParam}`;

  const reject = (res: Parameters<RequestHandler>[1], status: 401 | 403, error?: string, description?: string) => {
    let header = challenge;
    if (error) header += `, error="${error}"`;
    if (description) header += `, error_description="${description}"`;
    res.set("WWW-Authenticate", header).status(status).json({ error: error ?? "unauthorized", error_description: description });
  };

  return async (req, res, next) => {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(req.get("authorization") ?? "");
    if (!match?.[1]) return reject(res, 401);
    const token = match[1];

    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, jwks, {
        issuer: auth.issuer,
        // Asgardeo binds MCP tokens to the resource: aud holds the MCP URL (and the client ID).
        audience: auth.resource.href,
        // Asgardeo signs access tokens with RS256; nothing else is accepted (no "none", no HMAC).
        algorithms: ["RS256"],
        // RFC 9068 JWT access token; rejects ID tokens and other JWTs. Case-insensitive, and
        // "application/at+jwt" is treated the same.
        typ: "at+jwt",
        requiredClaims: ["exp", "sub"],
        clockTolerance: "30s",
      }));
    } catch (error) {
      if (error instanceof errors.JWKSTimeout || !(error instanceof errors.JOSEError)) {
        log.error("auth.jwks_unavailable", { message: error instanceof Error ? error.message : String(error) });
        res.status(503).json({ error: "temporarily_unavailable" });
        return;
      }
      const claimError = error instanceof errors.JWTClaimValidationFailed ? error : undefined;
      log.warn("auth.token_rejected", {
        code: error.code,
        claim: claimError?.claim,
        reason: claimError?.reason,
        iss: claimError?.payload.iss,
        aud: claimError?.payload.aud,
      });
      return reject(res, 401, "invalid_token");
    }

    // The token must also have been issued to the connector's own client: another Asgardeo app
    // authorized for the same resource (dev, test, a CLI) is refused even though aud matches.
    const authorizedParty = claimString(payload, "azp") ?? claimString(payload, "client_id");
    if (authorizedParty !== auth.clientId) {
      log.warn("auth.token_rejected", { code: "AZP_MISMATCH", aud: payload.aud, azp: authorizedParty });
      return reject(res, 401, "invalid_token");
    }

    const scopes = claimList(payload, "scope");
    const missing = auth.requiredScopes.filter((s) => !scopes.includes(s));
    if (missing.length) {
      log.warn("auth.insufficient_scope", { user: userRef(payload.sub as string), missing });
      return reject(res, 403, "insufficient_scope");
    }

    const groups = claimList(payload, auth.groupsClaim);
    if (auth.requiredGroups.length && !auth.requiredGroups.some((g) => groups.includes(g))) {
      log.warn("auth.group_denied", { user: userRef(payload.sub as string) });
      return reject(res, 403, "insufficient_scope", "user is not in a group allowed to use this server");
    }

    const user: UserIdentity = {
      sub: payload.sub as string,
      userRef: userRef(payload.sub as string),
      tokenId: tokenRef(payload, token),
      clientId: authorizedParty,
      groups,
    };
    const authInfo: AuthInfo = {
      token,
      clientId: authorizedParty ?? "",
      scopes,
      ...(typeof payload.exp === "number" ? { expiresAt: payload.exp } : {}),
      resource: auth.resource,
      extra: { user },
    };
    (req as typeof req & { auth?: AuthInfo }).auth = authInfo;
    next();
  };
}

/** Returns the signed-in user from the MCP request's auth info, if any. */
export function userFrom(authInfo: AuthInfo | undefined): UserIdentity | undefined {
  const user = authInfo?.extra?.["user"];
  return user && typeof user === "object" ? (user as UserIdentity) : undefined;
}
