// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

// Read-only sales tools. Each tool validates its arguments, checks the per-user rate limit,
// calls the backend, returns a trimmed set of fields, and writes one audit record.

import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { userFrom } from "./auth.js";
import { BackendError, type SalesBackend, type SalesRecord } from "./backend/types.js";
import { currentRequestId, log } from "./log.js";
import type { RateLimiter } from "./rateLimit.js";

export interface ToolContext {
  backend: SalesBackend;
  rateLimiter: RateLimiter;
  maxResults: number;
}

// Salesforce record IDs: 15 or 18 alphanumeric characters.
const sfId = z.string().regex(/^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/, "must be a 15 or 18 character Salesforce ID");
const shortText = z.string().trim().min(1).max(100);

// Fields returned to Claude, per entity (field minimisation).
const FIELDS = {
  customer: ["id", "name", "industry", "subIndustry", "salesRegion", "subRegion", "billingCountry", "accountType",
    "owner", "partnershipLevel", "arrNow", "numberOfOpenOpps", "website", "status"],
  contact: ["id", "name", "email", "title", "accountId", "customerId", "mailingCountry", "isPrimaryContact", "owner"],
  opportunity: ["id", "name", "customerId", "stageName", "closeDate", "arr", "arrType", "isWon", "businessUnit",
    "confidence", "renewalDelayed", "owner"],
  stageHistory: ["opportunityId", "stageName", "createdDate", "stages"],
} as const;

/** Keeps the listed fields; reduces nested owner objects to name and email. */
function pick(record: SalesRecord, fields: readonly string[]): SalesRecord {
  const out: SalesRecord = {};
  for (const field of fields) {
    if (!(field in record)) continue;
    let value = record[field];
    if (field === "owner" && value && typeof value === "object" && !Array.isArray(value)) {
      const o = value as Record<string, unknown>;
      value = { name: o["name"] ?? null, email: o["email"] ?? null };
    }
    out[field] = value;
  }
  return out;
}

function result(records: SalesRecord[], fields: readonly string[], maxResults: number): CallToolResult {
  const items = records.slice(0, maxResults).map((r) => pick(r, fields));
  const payload = { count: items.length, truncated: records.length > maxResults, items };
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function failure(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

// Tool arguments that can hold personal data (names, email addresses). Their values are replaced in
// logs; IDs, regions, industries, countries, status and paging values are kept for audit.
const PII_ARGS = new Set(["name", "email", "ownerEmails", "nameContains"]);

export function redactArgs(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).map(([k, v]) => [k, PII_ARGS.has(k) ? (Array.isArray(v) ? `[${v.length} redacted]` : "[redacted]") : v]),
  );
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

export function registerTools(server: McpServer, ctx: ToolContext): void {
  const limit = z.number().int().min(1).max(ctx.maxResults).optional()
    .describe(`Maximum records to return (1-${ctx.maxResults}, default ${Math.min(20, ctx.maxResults)})`);
  const offset = z.number().int().min(0).max(2000).optional().describe("Records to skip, for paging");

  /** Wraps a handler with rate limiting, error mapping and the audit record. */
  function run<A extends Record<string, unknown>>(
    tool: string,
    fields: readonly string[],
    call: (args: A, correlationId: string) => Promise<SalesRecord[]>,
  ) {
    return async (args: A, extra: { authInfo?: Parameters<typeof userFrom>[0] }): Promise<CallToolResult> => {
      const user = userFrom(extra.authInfo);
      const userKey = user?.sub ?? "anonymous";
      // Same ID as the HTTP request, so the access log, audit line, backend call and the
      // reference shown to the user all match.
      const correlationId = currentRequestId() ?? randomUUID();
      const audit = {
        tool, correlationId, user: user?.userRef, tokenId: user?.tokenId, client: user?.clientId,
        args: redactArgs(args),
      };
      if (!ctx.rateLimiter.allow(userKey)) {
        log.warn("tool.rate_limited", audit);
        return failure("Too many requests. Wait a minute and try again.");
      }
      const started = Date.now();
      try {
        const records = await call(args, correlationId);
        log.info("tool.call", { ...audit, outcome: "ok", rows: records.length, ms: Date.now() - started });
        return result(records, fields, ctx.maxResults);
      } catch (error) {
        const message = error instanceof BackendError ? error.message : "Unexpected error while reading sales data";
        log.error("tool.call", {
          ...audit, outcome: "error", ms: Date.now() - started,
          error: error instanceof Error ? error.message : String(error),
        });
        return failure(`${message} (reference ${correlationId})`);
      }
    };
  }

  const defaultLimit = Math.min(20, ctx.maxResults);

  server.registerTool("search_customers", {
    title: "Search customers",
    description:
      "Find customer accounts by name, region, industry, country or account owner. Returns account basics, " +
      "owner, ARR and number of open opportunities. Use the returned id with search_opportunities or search_contacts.",
    inputSchema: {
      name: shortText.optional().describe("Part of the account name, e.g. \"Acme\""),
      ids: z.array(sfId).min(1).max(50).optional().describe("Account IDs"),
      salesRegions: z.array(shortText).max(20).optional().describe("Sales regions, e.g. [\"EMEA\"]"),
      industries: z.array(shortText).max(20).optional(),
      billingCountries: z.array(shortText).max(50).optional(),
      ownerEmails: z.array(z.email()).max(20).optional().describe("Account owner email addresses"),
      realTime: z.boolean().optional().describe("Read live from Salesforce instead of the synced copy (slower)"),
      limit,
      offset,
    },
    annotations: { title: "Search customers", ...READ_ONLY },
  }, run("search_customers", FIELDS.customer, (a: {
    name?: string; ids?: string[]; salesRegions?: string[]; industries?: string[]; billingCountries?: string[];
    ownerEmails?: string[]; realTime?: boolean; limit?: number; offset?: number;
  }, cid) => ctx.backend.searchCustomers({
    ...(a.name ? { customerNameLike: a.name } : {}),
    ...(a.ids ? { ids: a.ids } : {}),
    ...(a.salesRegions ? { salesRegions: a.salesRegions } : {}),
    ...(a.industries ? { industries: a.industries } : {}),
    ...(a.billingCountries ? { billingCountries: a.billingCountries } : {}),
    ...(a.ownerEmails ? { customerOwners: a.ownerEmails } : {}),
    isRealTime: a.realTime ?? false,
    limit: a.limit ?? defaultLimit,
    offset: a.offset ?? 0,
  }, cid)));

  server.registerTool("search_contacts", {
    title: "Search contacts",
    description: "Find contacts by email, name or ID. Returns name, title, email, account and owner.",
    inputSchema: {
      email: z.email().optional().describe("Exact email address"),
      name: shortText.optional().describe("Part of the contact's name"),
      ids: z.array(sfId).min(1).max(50).optional().describe("Contact IDs"),
      limit,
      offset,
    },
    annotations: { title: "Search contacts", ...READ_ONLY },
  }, run("search_contacts", FIELDS.contact, (a: {
    email?: string; name?: string; ids?: string[]; limit?: number; offset?: number;
  }, cid) => {
    if (!a.email && !a.name && !a.ids) {
      throw new BackendError("Give at least one of email, name or ids");
    }
    return ctx.backend.searchContacts({
      ...(a.email ? { email: a.email } : {}),
      ...(a.name ? { name: a.name } : {}),
      ...(a.ids ? { ids: a.ids } : {}),
      limit: a.limit ?? defaultLimit,
      offset: a.offset ?? 0,
    }, cid);
  }));

  server.registerTool("search_opportunities", {
    title: "Search opportunities",
    description:
      "Find opportunities for one or more accounts, by name or ID. Returns stage, close date, ARR, type, " +
      "business unit, confidence and owner. Get account IDs from search_customers first.",
    inputSchema: {
      customerIds: z.array(sfId).min(1).max(50).optional().describe("Account IDs"),
      ids: z.array(sfId).min(1).max(50).optional().describe("Opportunity IDs"),
      nameContains: shortText.optional().describe("Part of the opportunity name"),
      status: z.enum(["open", "closed", "any"]).optional().describe("Default: any"),
      newestFirst: z.boolean().optional().describe("Sort by created date, newest first"),
      limit,
      offset,
    },
    annotations: { title: "Search opportunities", ...READ_ONLY },
  }, run("search_opportunities", FIELDS.opportunity, (a: {
    customerIds?: string[]; ids?: string[]; nameContains?: string; status?: "open" | "closed" | "any";
    newestFirst?: boolean; limit?: number; offset?: number;
  }, cid) => {
    if (!a.customerIds && !a.ids && !a.nameContains) {
      throw new BackendError("Give at least one of customerIds, ids or nameContains");
    }
    return ctx.backend.searchOpportunities({
      ...(a.customerIds ? { customerIds: a.customerIds } : {}),
      ...(a.ids ? { ids: a.ids } : {}),
      ...(a.nameContains ? { nameContains: a.nameContains } : {}),
      ...(a.status === "open" ? { isClosed: false } : a.status === "closed" ? { isClosed: true } : {}),
      ...(a.newestFirst ? { sortBy: "createdDate" as const, sortOrder: "DESC" as const } : {}),
      limit: a.limit ?? defaultLimit,
      offset: a.offset ?? 0,
    }, cid);
  }));

  server.registerTool("get_opportunity_stage_history", {
    title: "Get opportunity stage history",
    description: "Show how opportunities moved through sales stages over time, with the date of each stage change.",
    inputSchema: {
      opportunityIds: z.array(sfId).min(1).max(50).describe("Opportunity IDs"),
    },
    annotations: { title: "Get opportunity stage history", ...READ_ONLY },
  }, run("get_opportunity_stage_history", FIELDS.stageHistory, (a: { opportunityIds: string[] }, cid) =>
    ctx.backend.searchStageHistory({ opportunityIds: a.opportunityIds }, cid)));
}
