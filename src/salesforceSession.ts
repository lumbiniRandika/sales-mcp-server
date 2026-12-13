// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

// Salesforce OAuth 2.0 token exchange (RFC 8693): every read runs as the signed-in user.
//
// The user's validated Asgardeo access token is sent to Salesforce's token endpoint with the
// External Client App's credentials. Salesforce's token exchange handler (Apex) validates it and
// maps it to that user's existing, active Salesforce user; Salesforce returns an access token that
// runs as that user, so their sharing, field-level security and object permissions apply.
//
// There is no fallback: if the exchange fails, the tool call fails. Tokens are cached per user in
// memory for at most SF_TOKEN_TTL_SECONDS and are never logged.

import { createHash } from "node:crypto";
import type { UserIdentity } from "./auth.js";
import { describeFetchError } from "./backend/live.js";
import { BackendError } from "./backend/types.js";
import type { SalesforceConfig } from "./config.js";
import { log } from "./log.js";

const GRANT_TYPE = "urn:ietf:params:oauth:grant-type:token-exchange";
const MAX_CACHED_USERS = 10_000;

/** Shown to the user when the exchange fails; the Salesforce error goes only to the log. */
const NO_ACCESS =
  "Your Salesforce access could not be verified. You need an active Salesforce user that is " +
  "allowed to use this app; ask your Salesforce administrator if the problem continues.";

/** The user's Salesforce access token and the Salesforce User ID it runs as. */
export interface SalesforceSession {
  token: string;
  /** From the "id" URL in the exchange response; undefined if Salesforce didn't send it. */
  userId?: string;
}

interface CachedSession extends SalesforceSession {
  expiresAt: number;
}

/** Hash of the raw subject, so cache keys can't be read back from a heap dump as email addresses. */
function cacheKey(user: UserIdentity): string {
  return createHash("sha256").update(user.sub).digest("hex");
}

export class SalesforceSessions {
  private readonly sessions = new Map<string, CachedSession>();
  private readonly pending = new Map<string, Promise<SalesforceSession>>();

  constructor(
    private readonly config: SalesforceConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Returns the user's Salesforce access token, exchanging the Asgardeo token if none is cached.
   * Concurrent calls for the same user share one exchange.
   */
  async tokenFor(user: UserIdentity, asgardeoToken: string): Promise<string> {
    return (await this.sessionFor(user, asgardeoToken)).token;
  }

  /** As tokenFor, plus the Salesforce User ID the token runs as. */
  async sessionFor(user: UserIdentity, asgardeoToken: string): Promise<SalesforceSession> {
    const key = cacheKey(user);
    const cached = this.sessions.get(key);
    if (cached && this.now() < cached.expiresAt) return { token: cached.token, userId: cached.userId };

    let pending = this.pending.get(key);
    if (!pending) {
      pending = this.exchange(user, asgardeoToken)
        .then((session) => {
          this.store(key, session);
          return session;
        })
        .finally(() => this.pending.delete(key));
      this.pending.set(key, pending);
    }
    return pending;
  }

  /** Drops the user's cached token, e.g. after Salesforce rejected it. */
  invalidate(user: UserIdentity): void {
    this.sessions.delete(cacheKey(user));
  }

  private store(key: string, session: SalesforceSession): void {
    if (this.sessions.size >= MAX_CACHED_USERS) {
      const now = this.now();
      for (const [k, s] of this.sessions) if (now >= s.expiresAt) this.sessions.delete(k);
      // Still full: drop the oldest entry (Map keeps insertion order).
      if (this.sessions.size >= MAX_CACHED_USERS) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== undefined) this.sessions.delete(oldest);
      }
    }
    this.sessions.set(key, { ...session, expiresAt: this.now() + this.config.tokenTtlSeconds * 1000 });
  }

  private async exchange(user: UserIdentity, asgardeoToken: string): Promise<SalesforceSession> {
    const started = this.now();
    const body = new URLSearchParams({
      grant_type: GRANT_TYPE,
      subject_token: asgardeoToken,
      subject_token_type: this.config.subjectTokenType,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    });
    if (this.config.scope) body.set("scope", this.config.scope);

    let response: Response;
    try {
      response = await this.fetchImpl(this.config.tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body,
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      log.error("salesforce.exchange_failed", {
        user: user.userRef, tokenUrl: this.config.tokenUrl, timedOut, ms: this.now() - started, ...describeFetchError(error),
      });
      throw new BackendError(timedOut ? "Salesforce did not respond in time" : "Could not reach Salesforce");
    }

    const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      // e.g. invalid_grant (handler rejected the token or found no unique active user),
      // invalid_client (wrong consumer key/secret), or "user hasn't approved this consumer".
      log.warn("salesforce.exchange_rejected", {
        user: user.userRef,
        status: response.status,
        error: typeof json["error"] === "string" ? json["error"] : undefined,
        errorDescription: typeof json["error_description"] === "string" ? json["error_description"].slice(0, 200) : undefined,
        ms: this.now() - started,
      });
      throw new BackendError(NO_ACCESS, 403);
    }
    const token = json["access_token"];
    if (typeof token !== "string" || !token) {
      log.error("salesforce.exchange_invalid", { user: user.userRef, status: response.status });
      throw new BackendError(NO_ACCESS, 403);
    }
    // The Salesforce user ID is the last path segment of "id"; safe to log (not PII by itself).
    const idUrl = typeof json["id"] === "string" ? json["id"] : "";
    const lastSegment = idUrl.split("/").pop() ?? "";
    const userId = /^005[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/.test(lastSegment) ? lastSegment : undefined;
    log.info("salesforce.exchange", {
      user: user.userRef,
      salesforceUserId: userId,
      scope: typeof json["scope"] === "string" ? json["scope"] : undefined,
      ms: this.now() - started,
    });
    return { token, userId };
  }
}
