// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

// Client for the sales entity service exposed through Choreo. Authenticates as the MCP
// server's own application (OAuth 2.0 client credentials); the user's Asgardeo token is never sent.
// It calls only the /as-user routes and adds the user's Salesforce token, obtained by token exchange,
// as X-Salesforce-Token, so Salesforce applies that user's access. The integration-user routes are
// never called.

import type { BackendConfig } from "../config.js";
import { log } from "../log.js";
import {
  BackendError,
  type BackendRequest,
  type ReportSearchFilter,
  SALESFORCE_FIELD_ACCESS,
  SALESFORCE_TOKEN_REJECTED,
  SalesforceFieldAccessError,
  SalesforceTokenRejectedError,
  type ActivityFilter,
  type ContactFilter,
  type CustomersFilter,
  type LineItemFilter,
  type OpportunityContactFilter,
  type OpportunityFilter,
  type RecentRecordsFilter,
  type SalesSearchFilter,
  type SalesBackend,
  type SalesRecord,
  type StageHistoryFilter,
} from "./types.js";

/**
 * Node's fetch reports every network failure as "fetch failed"; the reason (DNS, refused
 * connection, TLS certificate, reset) is in error.cause. Returned for logs, never to users.
 */
export function describeFetchError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { message: String(error) };
  const cause = (error as { cause?: unknown }).cause as { code?: unknown; message?: unknown; hostname?: unknown } | undefined;
  return {
    error: error.name,
    message: error.message,
    ...(cause && typeof cause === "object"
      ? {
          causeCode: typeof cause.code === "string" ? cause.code : undefined, // e.g. ENOTFOUND, ECONNREFUSED, UNABLE_TO_VERIFY_LEAF_SIGNATURE
          causeMessage: typeof cause.message === "string" ? cause.message : undefined,
          causeHost: typeof cause.hostname === "string" ? cause.hostname : undefined,
        }
      : {}),
  };
}

/** Safe identifiers only: error codes and header values, never free text from a response. */
function safeToken(value: unknown, max = 60): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const cleaned = String(value).replace(/[^A-Za-z0-9_.:\/\- ]/g, "").trim().slice(0, max);
  return cleaned || undefined;
}

interface ErrorBody {
  json?: Record<string, unknown>;
  /** For logs: where the error came from, without the body itself. */
  info: Record<string, unknown>;
}

/**
 * Reads an error response once and describes its origin for the logs: the JSON error code
 * (entity service codes, or Choreo gateway codes such as 900908), or for HTML the page title
 * (e.g. a Cloudflare challenge), plus the server and cf-ray headers. Bodies are not logged.
 */
async function readErrorBody(response: Response): Promise<ErrorBody> {
  const contentType = response.headers.get("content-type") ?? "";
  const text = await response.text().catch(() => "");
  const info: Record<string, unknown> = {
    server: safeToken(response.headers.get("server")),
    cfRay: safeToken(response.headers.get("cf-ray")),
    contentType: safeToken(contentType.split(";")[0]),
  };
  if (!text) return { info: { ...info, bodyKind: "empty" } };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const json = parsed as Record<string, unknown>;
      const code = json["code"] ?? json["error"] ?? (json["fault"] as { code?: unknown } | undefined)?.code;
      return { json, info: { ...info, bodyKind: "json", code: safeToken(code) } };
    }
  } catch {
    // not JSON
  }
  if (/<html|<!doctype/i.test(text)) {
    const title = /<title[^>]*>([^<]{0,120})<\/title>/i.exec(text)?.[1];
    return { info: { ...info, bodyKind: "html", htmlTitle: safeToken(title) } };
  }
  return { info: { ...info, bodyKind: "text" } };
}

/** Every route is the per-user variant. */
const ROUTE_PREFIX = "/as-user";

interface CachedToken {
  value: string;
  expiresAt: number;
}

export class LiveBackend implements SalesBackend {
  private token: CachedToken | undefined;
  private pendingToken: Promise<string> | undefined;

  constructor(private readonly config: BackendConfig, private readonly fetchImpl: typeof fetch = fetch) {}

  searchCustomers(filter: CustomersFilter, req: BackendRequest) {
    return this.post("/customer-search", filter, req);
  }

  searchContacts(filter: ContactFilter, req: BackendRequest) {
    return this.post("/contacts/search", filter, req);
  }

  searchOpportunities(filter: OpportunityFilter, req: BackendRequest) {
    return this.post("/opportunities/search", filter, req);
  }

  searchStageHistory(filter: StageHistoryFilter, req: BackendRequest) {
    return this.post("/opportunities/stage-history/search", filter, req);
  }

  searchLineItems(filter: LineItemFilter, req: BackendRequest) {
    return this.post("/opportunity-line-items/search", filter, req);
  }

  searchOpportunityContacts(filter: OpportunityContactFilter, req: BackendRequest) {
    return this.post("/opportunity-contacts/search", filter, req);
  }

  searchActivities(filter: ActivityFilter, req: BackendRequest) {
    return this.post("/opportunities/activities/search", filter, req);
  }

  salesforceIdentity(req: BackendRequest) {
    // The entity service answers with one identity object, not a list.
    return this.post("/whoami", {}, req, { single: true });
  }

  accessCheck(req: BackendRequest) {
    return this.post("/access-check", {}, req, { single: true });
  }

  recentRecords(filter: RecentRecordsFilter, req: BackendRequest) {
    return this.post("/recent", filter, req);
  }

  searchSales(filter: SalesSearchFilter, req: BackendRequest) {
    // One object grouping the matches by entity.
    return this.post("/search", filter, req, { single: true });
  }

  searchReports(filter: ReportSearchFilter, req: BackendRequest) {
    return this.post("/reports/search", filter, req);
  }

  /** Returns a cached access token, fetching a new one shortly before expiry. One fetch at a time. */
  private async accessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.token && Date.now() < this.token.expiresAt) return this.token.value;
    if (!this.pendingToken) {
      this.pendingToken = this.fetchToken().finally(() => {
        this.pendingToken = undefined;
      });
    }
    return this.pendingToken;
  }

  private async fetchToken(): Promise<string> {
    const started = Date.now();
    const body = new URLSearchParams({ grant_type: "client_credentials" });
    if (this.config.scopes) body.set("scope", this.config.scopes);
    const basic = Buffer.from(`${encodeURIComponent(this.config.clientId)}:${encodeURIComponent(this.config.clientSecret)}`).toString("base64");
    let response: Response;
    try {
      response = await this.fetchImpl(this.config.tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", Authorization: `Basic ${basic}` },
        body,
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      log.error("backend.token_request_failed", { tokenUrl: this.config.tokenUrl, timedOut, ms: Date.now() - started, ...describeFetchError(error) });
      throw new BackendError("Could not reach the backend token endpoint");
    }
    if (!response.ok) {
      // 400/401: wrong client ID or secret, or a scope the application may not request.
      log.error("backend.token_rejected", { tokenUrl: this.config.tokenUrl, status: response.status, ms: Date.now() - started });
      await response.body?.cancel();
      throw new BackendError("The backend rejected the server's credentials", response.status);
    }
    const json = (await response.json().catch(() => ({}))) as { access_token?: unknown; expires_in?: unknown };
    if (typeof json.access_token !== "string" || !json.access_token) {
      log.error("backend.token_invalid", { tokenUrl: this.config.tokenUrl, status: response.status });
      throw new BackendError("The backend token response had no access_token");
    }
    const lifetimeSeconds = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 300;
    // Refresh 60 s early (or at half-life for very short tokens).
    const margin = Math.min(60, lifetimeSeconds / 2);
    this.token = { value: json.access_token, expiresAt: Date.now() + (lifetimeSeconds - margin) * 1000 };
    // Never the token itself.
    log.info("backend.token", { tokenUrl: this.config.tokenUrl, status: response.status, expiresIn: lifetimeSeconds, ms: Date.now() - started });
    return json.access_token;
  }

  private async post(
    route: string, payload: unknown, req: BackendRequest, opts: { single?: boolean } = {}, retried = false,
  ): Promise<SalesRecord[]> {
    const { correlationId, salesforceToken } = req;
    // Fail closed: a request without the user's Salesforce token is never sent.
    if (!salesforceToken) {
      log.error("backend.request", { path: route, correlationId, outcome: "missing_salesforce_token" });
      throw new BackendError("Could not verify your Salesforce access");
    }
    const path = `${ROUTE_PREFIX}${route}`;
    const token = await this.accessToken(retried);
    const started = Date.now();
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.config.baseUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          correlationId,
          "X-Salesforce-Token": salesforceToken,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      log.error("backend.request_failed", {
        method: "POST",
        url: `${this.config.baseUrl}${path}`,
        correlationId,
        timedOut,
        ms: Date.now() - started,
        ...describeFetchError(error),
      });
      throw new BackendError(timedOut ? "The sales backend did not respond in time" : "Could not reach the sales backend");
    }

    if (response.status === 401) {
      // The entity service marks a rejected user token with a code; anything else is the gateway
      // rejecting the server's own token.
      const { json: body, info } = await readErrorBody(response);
      if (body?.["code"] === SALESFORCE_TOKEN_REJECTED) {
        log.warn("backend.request", { method: "POST", path, correlationId, status: 401, ms: Date.now() - started, retried, outcome: "salesforce_token_rejected" });
        throw new SalesforceTokenRejectedError();
      }
      // The server's token was revoked or expired early: refresh once and retry.
      if (!retried) {
        log.warn("backend.request", { method: "POST", path, correlationId, status: 401, ms: Date.now() - started, outcome: "retrying_with_new_token", ...info });
        return this.post(route, payload, req, opts, true);
      }
      log.warn("backend.request", { method: "POST", path, correlationId, status: 401, ms: Date.now() - started, retried, outcome: "error", ...info });
      throw new BackendError("The sales backend returned an error (HTTP 401)", 401);
    }

    const ms = Date.now() - started;
    if (response.status === 403) {
      const { json: body, info } = await readErrorBody(response);
      if (body?.["code"] === SALESFORCE_FIELD_ACCESS) {
        // Salesforce metadata (an API name), but shown to the model: keep only API-name characters.
        const rawMissing = body["missing"];
        const missing = typeof rawMissing === "string"
          ? rawMissing.replace(/[^A-Za-z0-9_. ()]/g, "").slice(0, 120) || undefined
          : undefined;
        log.warn("backend.request", { method: "POST", path, correlationId, status: 403, ms, retried, outcome: "salesforce_field_access", missing });
        throw new SalesforceFieldAccessError(missing);
      }
      log.warn("backend.request", { method: "POST", path, correlationId, status: 403, ms, retried, outcome: "error", ...info });
      throw new BackendError("The sales backend returned an error (HTTP 403)", 403);
    }
    if (!response.ok) {
      const { info } = await readErrorBody(response);
      log.warn("backend.request", { method: "POST", path, correlationId, status: response.status, ms, retried, outcome: "error", ...info });
      if (response.status === 400) throw new BackendError("The sales backend rejected the search criteria", 400);
      throw new BackendError(`The sales backend returned an error (HTTP ${response.status})`, response.status);
    }
    let json: unknown = await response.json().catch(() => undefined);
    if (opts.single && json && typeof json === "object" && !Array.isArray(json)) json = [json];
    if (!Array.isArray(json)) {
      log.error("backend.request", { method: "POST", path, correlationId, status: response.status, ms, retried, outcome: "unexpected_response" });
      throw new BackendError("The sales backend returned an unexpected response");
    }
    const records = json.filter((item): item is SalesRecord => !!item && typeof item === "object" && !Array.isArray(item));
    // Request and response bodies are not logged: they hold customer data.
    log.info("backend.request", { method: "POST", path, correlationId, status: response.status, ms, retried, outcome: "ok", records: records.length });
    return records;
  }
}
