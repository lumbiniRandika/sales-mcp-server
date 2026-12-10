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
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { userFrom } from "./auth.js";
import {
  BackendError,
  type BackendRequest,
  type SalesBackend,
  type SalesRecord,
  SalesforceTokenRejectedError,
} from "./backend/types.js";
import { currentRequestId, log } from "./log.js";
import type { DailyLimiter, RateLimiter } from "./rateLimit.js";
import type { SalesforceSessions } from "./salesforceSession.js";

export interface ToolContext {
  backend: SalesBackend;
  rateLimiter: RateLimiter;
  dailyLimiter: DailyLimiter;
  maxResults: number;
  /** Set in user mode (SF_AUTH_MODE=user): exchanges the caller's token for their Salesforce token. */
  salesforce?: SalesforceSessions;
}

// Salesforce record IDs: 15 or 18 alphanumeric characters.
const sfId = z.string().regex(/^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/, "must be a 15 or 18 character Salesforce ID");
const shortText = z.string().trim().min(1).max(100);
// Free-text search terms: at least 2 characters and no wildcard characters, so a search can't be
// turned into "match everything" (the entity service also escapes LIKE wildcards).
const searchText = z.string().trim().min(2).max(100)
  .regex(/^[^%_*]*$/, "must not contain the wildcard characters %, _ or *");

/** Longest text value returned to Claude; longer values are cut (limits injected or bulky text). */
const MAX_TEXT = 300;
const capText = (value: unknown): unknown =>
  typeof value === "string" && value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;

// Fields returned to Claude, per entity (field minimisation).
const FIELDS = {
  customer: ["id", "name", "industry", "subIndustry", "salesRegion", "subRegion", "billingCountry", "accountType",
    "owner", "partnershipLevel", "arrNow", "numberOfOpenOpps", "website", "status"],
  contact: ["id", "name", "email", "title", "accountId", "customerId", "mailingCountry", "isPrimaryContact", "owner"],
  opportunity: ["id", "name", "customerId", "stageName", "closeDate", "arr", "arrType", "isWon", "businessUnit",
    "confidence", "renewalDelayed", "owner"],
  stageHistory: ["opportunityId", "stageName", "createdDate", "stages"],
  // Commission is left out on purpose.
  lineItem: ["id", "name", "product", "quantity", "unitPrice", "discount", "totalPrice", "serviceStartDate",
    "serviceEndDate", "environment", "classification", "businessUnit", "description"],
  opportunityContact: ["contactId", "name", "title", "email", "role", "isPrimary"],
  // Subjects only: the entity service doesn't read email bodies or notes on this route.
  activity: ["id", "type", "subtype", "subject", "occurredAt", "open", "relatedTo", "ownerName", "ownerEmail",
    "contactName", "direction"],
  recent: ["id", "name", "type", "lastViewedDate"],
  searchAccount: ["id", "name", "industry", "billingCountry", "website", "owner"],
  searchContact: ["id", "name", "title", "email", "accountId", "accountName"],
  searchOpportunity: ["id", "name", "stageName", "closeDate", "accountId", "accountName", "owner"],
  identity: ["userId", "organizationId", "username", "name", "email", "timeZone", "locale", "role", "profile",
    "manager", "sampleAccounts"],
  report: ["id", "name", "folderName", "description", "format", "lastRunDate"],
} as const;

// Nested objects are reduced to these keys; any other nested object or array is dropped.
const NESTED: Record<string, readonly string[]> = {
  owner: ["name", "email"],
  manager: ["name", "email"],
  product: ["name", "productCode", "family"],
};

/** Keeps the listed fields; reduces nested owner, manager and product objects to a few keys. */
function pick(record: SalesRecord, fields: readonly string[]): SalesRecord {
  const out: SalesRecord = {};
  for (const field of fields) {
    if (!(field in record)) continue;
    let value = record[field];
    const keep = NESTED[field];
    if (keep && value && typeof value === "object" && !Array.isArray(value)) {
      const o = value as Record<string, unknown>;
      value = Object.fromEntries(keep.map((k) => [k, capText(o[k] ?? null)]));
    }
    out[field] = capText(value);
  }
  return out;
}

/**
 * Returns at most pageSize records. Tools ask the backend for pageSize + 1, so "truncated" is true
 * exactly when more results exist and Claude can page with offset.
 */
function page(records: SalesRecord[], fields: readonly string[], pageSize: number) {
  const items = records.slice(0, pageSize).map((r) => pick(r, fields));
  return { count: items.length, truncated: records.length > pageSize, items };
}

function result(records: SalesRecord[], fields: readonly string[], pageSize: number): CallToolResult {
  return json(page(records, fields, pageSize));
}

function json(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function failure(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

// Tool arguments that can hold personal data (names, email addresses). Their values are replaced in
// logs; IDs, regions, industries, countries, status and paging values are kept for audit.
const PII_ARGS = new Set(["name", "email", "ownerEmails", "nameContains", "term"]);

export function redactArgs(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).map(([k, v]) => [k, PII_ARGS.has(k) ? (Array.isArray(v) ? `[${v.length} redacted]` : "[redacted]") : v]),
  );
}

// Which tools read through each /as-user route, for check_salesforce_access.
const ROUTE_TOOLS: Record<string, readonly string[]> = {
  "customer-search": ["search_customers", "get_account_overview"],
  "contacts/search": ["search_contacts", "get_account_overview"],
  "opportunities/search": ["search_opportunities", "get_account_overview", "get_opportunity_overview"],
  "opportunities/stage-history/search": ["get_opportunity_stage_history"],
  "opportunity-line-items/search": ["get_opportunity_overview"],
  "opportunity-contacts/search": ["get_opportunity_overview"],
  "opportunities/activities/search": ["get_opportunity_overview"],
  "reports/search": ["search_reports"],
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

export function registerTools(server: McpServer, ctx: ToolContext): void {
  const limit = z.number().int().min(1).max(ctx.maxResults).optional()
    .describe(`Maximum records to return (1-${ctx.maxResults}, default ${Math.min(20, ctx.maxResults)})`);
  const offset = z.number().int().min(0).max(2000).optional().describe("Records to skip, for paging");

  /** A list tool: the handler returns records; the reply is a page of picked fields. */
  function run<A extends Record<string, unknown>>(
    tool: string,
    fields: readonly string[],
    call: (args: A, req: BackendRequest) => Promise<SalesRecord[]>,
    pageSize: (args: A) => number = () => ctx.maxResults,
  ) {
    return guarded<A>(tool, async (args, req) => {
      const records = await call(args, req);
      return { rows: records.length, reply: result(records, fields, Math.min(pageSize(args), ctx.maxResults)) };
    });
  }

  /**
   * Wraps a handler with the per-minute and daily limits, the Salesforce token (user mode), error
   * mapping and the audit record. One tool call counts once against the limits, however many
   * backend requests the handler makes.
   */
  function guarded<A extends Record<string, unknown>>(
    tool: string,
    handler: (args: A, req: BackendRequest) => Promise<{ rows: number; reply: CallToolResult }>,
  ) {
    return async (args: A, extra: { authInfo?: AuthInfo }): Promise<CallToolResult> => {
      const user = userFrom(extra.authInfo);
      const userKey = user?.sub ?? "anonymous";
      // Same ID as the HTTP request, so the access log, audit line, backend call and the
      // reference shown to the user all match.
      const correlationId = currentRequestId() ?? randomUUID();
      const audit = {
        tool, correlationId, user: user?.userRef, tokenId: user?.tokenId, client: user?.clientId,
        salesforceAuth: ctx.salesforce ? "user" : "integration",
        args: redactArgs(args),
      };
      if (!ctx.rateLimiter.allow(userKey)) {
        log.warn("tool.rate_limited", audit);
        return failure("Too many requests. Wait a minute and try again.");
      }
      if (!ctx.dailyLimiter.allow(userKey)) {
        log.warn("tool.daily_limit", audit);
        return failure("Daily limit for sales data requests reached. Try again tomorrow.");
      }
      const started = Date.now();
      try {
        const { rows, reply } = await callBackend(args, correlationId, user, extra.authInfo?.token, handler);
        log.info("tool.call", { ...audit, outcome: "ok", rows, ms: Date.now() - started });
        return reply;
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

  /**
   * Calls the backend. In user mode it first gets the user's Salesforce token; if Salesforce rejects
   * a cached token, it drops it and exchanges once more. There is no fallback to the integration user.
   */
  async function callBackend<A, T>(
    args: A,
    correlationId: string,
    user: ReturnType<typeof userFrom>,
    asgardeoToken: string | undefined,
    call: (args: A, req: BackendRequest) => Promise<T>,
  ): Promise<T> {
    const sessions = ctx.salesforce;
    if (!sessions) return call(args, { correlationId });
    if (!user || !asgardeoToken) throw new BackendError("Could not verify your Salesforce access");
    const asUser = async (): Promise<BackendRequest> => {
      const session = await sessions.sessionFor(user, asgardeoToken);
      return { correlationId, salesforceToken: session.token, salesforceUserId: session.userId };
    };
    try {
      return await call(args, await asUser());
    } catch (error) {
      if (!(error instanceof SalesforceTokenRejectedError)) throw error;
      sessions.invalidate(user);
      return call(args, await asUser());
    }
  }

  /** The caller's Salesforce User ID, for "my records" filters (user mode only). */
  function myUserId(req: BackendRequest): string {
    if (!req.salesforceUserId) throw new BackendError("Could not tell which Salesforce user you are");
    return req.salesforceUserId;
  }

  const defaultLimit = Math.min(20, ctx.maxResults);
  const pageOf = (a: { limit?: number }) => a.limit ?? defaultLimit;
  // In user mode every read must go to Salesforce as the user: the synced-database path of
  // customer search applies no per-user sharing, so it is never used and the option is hidden.
  const userMode = !!ctx.salesforce;

  server.registerTool("search_customers", {
    title: "Search customers",
    description:
      "Find customer accounts by name, region, industry, country or account owner. Returns account basics, " +
      "owner, ARR and number of open opportunities. Use the returned id with search_opportunities or search_contacts.",
    inputSchema: {
      name: searchText.optional().describe("Part of the account name, e.g. \"Acme\" (at least 2 characters)"),
      ids: z.array(sfId).min(1).max(50).optional().describe("Account IDs"),
      salesRegions: z.array(shortText).max(20).optional().describe("Sales regions, e.g. [\"EMEA\"]"),
      industries: z.array(shortText).max(20).optional(),
      billingCountries: z.array(shortText).max(50).optional(),
      ownerEmails: z.array(z.email()).max(20).optional().describe(userMode
        ? "Email addresses of the account owner, renewal manager or field sales owner"
        : "Account owner email addresses (with realTime, also matches the renewal manager and field sales owner)"),
      ...(userMode ? {
        ownedByMe: z.boolean().optional().describe("Only accounts I own in Salesforce"),
      } : {
        realTime: z.boolean().optional().describe("Read live from Salesforce instead of the synced copy (slower)"),
      }),
      limit,
      offset,
    },
    annotations: { title: "Search customers", ...READ_ONLY },
  }, run("search_customers", FIELDS.customer, (a: {
    name?: string; ids?: string[]; salesRegions?: string[]; industries?: string[]; billingCountries?: string[];
    ownerEmails?: string[]; ownedByMe?: boolean; realTime?: boolean; limit?: number; offset?: number;
  }, req) => {
    const isRealTime = userMode ? true : a.realTime ?? false;
    return ctx.backend.searchCustomers({
      ...(a.name ? { customerNameLike: a.name } : {}),
      ...(a.ids ? { ids: a.ids } : {}),
      ...(a.salesRegions ? { salesRegions: a.salesRegions } : {}),
      ...(a.industries ? { industries: a.industries } : {}),
      ...(a.billingCountries ? { billingCountries: a.billingCountries } : {}),
      // The entity service applies customerOwners only on the synced-database path; on the
      // Salesforce path the owner-email filter is customerOwnersAnyRole.
      ...(a.ownerEmails ? (isRealTime ? { customerOwnersAnyRole: a.ownerEmails } : { customerOwners: a.ownerEmails }) : {}),
      ...(a.ownedByMe ? { ownerIds: [myUserId(req)] } : {}),
      isRealTime,
      limit: pageOf(a) + 1,
      offset: a.offset ?? 0,
    }, req);
  }, pageOf));

  server.registerTool("search_contacts", {
    title: "Search contacts",
    description: "Find contacts by email, name or ID. Returns name, title, email, account and owner.",
    inputSchema: {
      email: z.email().optional().describe("Exact email address"),
      name: searchText.optional().describe("The contact's full name (exact match)"),
      ids: z.array(sfId).min(1).max(50).optional().describe("Contact IDs"),
      limit,
      offset,
    },
    annotations: { title: "Search contacts", ...READ_ONLY },
  }, run("search_contacts", FIELDS.contact, (a: {
    email?: string; name?: string; ids?: string[]; limit?: number; offset?: number;
  }, req) => {
    if (!a.email && !a.name && !a.ids) {
      throw new BackendError("Give at least one of email, name or ids");
    }
    return ctx.backend.searchContacts({
      ...(a.email ? { email: a.email } : {}),
      ...(a.name ? { name: a.name } : {}),
      ...(a.ids ? { ids: a.ids } : {}),
      limit: pageOf(a) + 1,
      offset: a.offset ?? 0,
    }, req);
  }, pageOf));

  server.registerTool("search_opportunities", {
    title: "Search opportunities",
    description:
      "Find opportunities for one or more accounts, by name or ID" + (userMode ? ", or the ones I own" : "") +
      ". Returns stage, close date, ARR, type, business unit, confidence and owner. " +
      "Get account IDs from search_customers first.",
    inputSchema: {
      customerIds: z.array(sfId).min(1).max(50).optional().describe("Account IDs"),
      ids: z.array(sfId).min(1).max(50).optional().describe("Opportunity IDs"),
      nameContains: searchText.optional().describe("Part of the opportunity name (at least 2 characters)"),
      status: z.enum(["open", "closed", "any"]).optional().describe("Default: any"),
      newestFirst: z.boolean().optional().describe("Sort by created date, newest first"),
      ...(userMode ? { ownedByMe: z.boolean().optional().describe("Only opportunities I own in Salesforce") } : {}),
      limit,
      offset,
    },
    annotations: { title: "Search opportunities", ...READ_ONLY },
  }, run("search_opportunities", FIELDS.opportunity, (a: {
    customerIds?: string[]; ids?: string[]; nameContains?: string; status?: "open" | "closed" | "any";
    newestFirst?: boolean; ownedByMe?: boolean; limit?: number; offset?: number;
  }, req) => {
    if (!a.customerIds && !a.ids && !a.nameContains && !a.ownedByMe) {
      throw new BackendError(`Give at least one of customerIds, ids or nameContains${userMode ? ", or ownedByMe" : ""}`);
    }
    return ctx.backend.searchOpportunities({
      ...(a.ownedByMe ? { ownerIds: [myUserId(req)] } : {}),
      ...(a.customerIds ? { customerIds: a.customerIds } : {}),
      ...(a.ids ? { ids: a.ids } : {}),
      ...(a.nameContains ? { nameContains: a.nameContains } : {}),
      ...(a.status === "open" ? { isClosed: false } : a.status === "closed" ? { isClosed: true } : {}),
      ...(a.newestFirst ? { sortBy: "createdDate" as const, sortOrder: "DESC" as const } : {}),
      limit: pageOf(a) + 1,
      offset: a.offset ?? 0,
    }, req);
  }, pageOf));

  const OVERVIEW_DEFAULT = Math.min(10, ctx.maxResults);
  const OVERVIEW_MAX = Math.min(25, ctx.maxResults);
  server.registerTool("get_account_overview", {
    title: "Get account overview",
    description:
      "One account with its contacts and opportunities, in one call. Use it when you have an account ID and " +
      "want the full picture, e.g. \"who are the contacts at Acme and what deals are open\". " +
      "Get the account ID from search_customers.",
    inputSchema: {
      accountId: sfId.describe("Account ID"),
      opportunityStatus: z.enum(["open", "closed", "any"]).optional().describe("Default: open"),
      limit: z.number().int().min(1).max(OVERVIEW_MAX).optional()
        .describe(`Maximum contacts and opportunities to return, each (1-${OVERVIEW_MAX}, default ${OVERVIEW_DEFAULT})`),
    },
    annotations: { title: "Get account overview", ...READ_ONLY },
  }, guarded("get_account_overview", async (a: {
    accountId: string; opportunityStatus?: "open" | "closed" | "any"; limit?: number;
  }, req) => {
    const n = a.limit ?? OVERVIEW_DEFAULT;
    const status = a.opportunityStatus ?? "open";
    // Three reads in parallel; each one runs as the user in user mode, so a record the user can't
    // see is simply absent.
    const [accounts, contacts, opportunities] = await Promise.all([
      ctx.backend.searchCustomers({ ids: [a.accountId], isRealTime: userMode, limit: 1, offset: 0 }, req),
      ctx.backend.searchContacts({ accountId: a.accountId, limit: n + 1, offset: 0 }, req),
      ctx.backend.searchOpportunities({
        customerIds: [a.accountId],
        ...(status === "open" ? { isClosed: false } : status === "closed" ? { isClosed: true } : {}),
        sortBy: "createdDate", sortOrder: "DESC", limit: n + 1, offset: 0,
      }, req),
    ]);
    const account = accounts[0] ? pick(accounts[0], FIELDS.customer) : null;
    return {
      rows: accounts.length + contacts.length + opportunities.length,
      reply: json({
        account,
        ...(account ? {} : { note: "No account with this ID, or you don't have access to it." }),
        contacts: page(contacts, FIELDS.contact, n),
        opportunities: { status, ...page(opportunities, FIELDS.opportunity, n) },
      }),
    };
  }));

  const OPP_DEFAULT = Math.min(20, ctx.maxResults);
  const OPP_MAX = Math.min(50, ctx.maxResults);
  const ACTIVITY_DEFAULT = Math.min(10, ctx.maxResults);
  const ACTIVITY_MAX = Math.min(25, ctx.maxResults);
  server.registerTool("get_opportunity_overview", {
    title: "Get opportunity overview",
    description:
      "One opportunity with its products (line items), its contacts and their roles, and its latest activity " +
      "(tasks, meetings and emails, subjects only), in one call. Use it for \"what's on this deal\", " +
      "\"who's involved\" or \"what happened last\". Get the opportunity ID from search_opportunities, " +
      "get_account_overview or search_sales.",
    inputSchema: {
      opportunityId: sfId.describe("Opportunity ID"),
      limit: z.number().int().min(1).max(OPP_MAX).optional()
        .describe(`Maximum line items and contacts to return, each (1-${OPP_MAX}, default ${OPP_DEFAULT})`),
      activityLimit: z.number().int().min(0).max(ACTIVITY_MAX).optional()
        .describe(`Latest activities to return (0-${ACTIVITY_MAX}, default ${ACTIVITY_DEFAULT}; 0 skips activity)`),
    },
    annotations: { title: "Get opportunity overview", ...READ_ONLY },
  }, guarded("get_opportunity_overview", async (a: { opportunityId: string; limit?: number; activityLimit?: number }, req) => {
    const n = a.limit ?? OPP_DEFAULT;
    const activityLimit = a.activityLimit ?? ACTIVITY_DEFAULT;
    // Parallel reads; in user mode each runs as the user, so what they can't see is absent.
    const [opportunities, lineItems, contacts, activityGroups] = await Promise.all([
      ctx.backend.searchOpportunities({ ids: [a.opportunityId], limit: 1, offset: 0 }, req),
      ctx.backend.searchLineItems({ opportunityId: a.opportunityId, limit: n + 1, offset: 0 }, req),
      ctx.backend.searchOpportunityContacts({ opportunityId: a.opportunityId, limit: n + 1, offset: 0 }, req),
      activityLimit > 0
        ? ctx.backend.searchActivities({ opportunityIds: [a.opportunityId] }, req)
        : Promise.resolve([] as SalesRecord[]),
    ]);
    const opportunity = opportunities[0] ? pick(opportunities[0], FIELDS.opportunity) : null;
    // The entity service returns every activity, newest first; only the latest few are shown.
    const group = activityGroups.find((g) => g["opportunityId"] === a.opportunityId);
    const activities = (Array.isArray(group?.["activities"]) ? (group["activities"] as unknown[]) : [])
      .filter((r): r is SalesRecord => !!r && typeof r === "object" && !Array.isArray(r));
    return {
      rows: opportunities.length + lineItems.length + contacts.length + activities.length,
      reply: json({
        opportunity,
        ...(opportunity ? {} : { note: "No opportunity with this ID, or you don't have access to it." }),
        lineItems: page(lineItems, FIELDS.lineItem, n),
        contacts: page(contacts, FIELDS.opportunityContact, n),
        ...(activityLimit > 0 ? { activities: page(activities, FIELDS.activity, activityLimit) } : {}),
      }),
    };
  }));

  server.registerTool("get_opportunity_stage_history", {
    title: "Get opportunity stage history",
    description: "Show how opportunities moved through sales stages over time, with the date of each stage change.",
    inputSchema: {
      opportunityIds: z.array(sfId).min(1).max(50).describe("Opportunity IDs"),
    },
    annotations: { title: "Get opportunity stage history", ...READ_ONLY },
  }, run("get_opportunity_stage_history", FIELDS.stageHistory, (a: { opportunityIds: string[] }, req) =>
    ctx.backend.searchStageHistory({ opportunityIds: a.opportunityIds }, req)));

  // Per-user discovery tools. User mode only: they only make sense as the signed-in user.
  if (userMode) {
    // One more than shown is requested so "truncated" is accurate; the entity service allows 25.
    const RECENT_MAX = Math.min(20, ctx.maxResults);
    const RECENT_DEFAULT = Math.min(10, RECENT_MAX);
    server.registerTool("get_recent_records", {
      title: "Get my recent records",
      description:
        "Accounts, contacts or opportunities I recently viewed or changed in Salesforce, newest first. " +
        "Use it when I say \"my recent accounts\" or \"that opportunity I was looking at\" without a name or ID. " +
        "Returns IDs and names; use the search tools with the IDs for details.",
      inputSchema: {
        object: z.enum(["Account", "Contact", "Opportunity"]).describe("Which kind of record"),
        limit: z.number().int().min(1).max(RECENT_MAX).optional()
          .describe(`Maximum records (1-${RECENT_MAX}, default ${RECENT_DEFAULT})`),
      },
      annotations: { title: "Get my recent records", ...READ_ONLY },
    }, run("get_recent_records", FIELDS.recent, (a: { object: "Account" | "Contact" | "Opportunity"; limit?: number }, req) =>
      ctx.backend.recentRecords({ object: a.object, limit: (a.limit ?? RECENT_DEFAULT) + 1 }, req),
    (a) => a.limit ?? RECENT_DEFAULT));

    // As above; the entity service allows 20 per object.
    const SEARCH_MAX = Math.min(15, ctx.maxResults);
    const SEARCH_DEFAULT = Math.min(5, SEARCH_MAX);
    server.registerTool("search_sales", {
      title: "Search accounts, contacts and opportunities",
      description:
        "Find a name across accounts, contacts and opportunities at once, e.g. \"everything about Acme\". " +
        "Use it when you don't know which kind of record holds the name. Returns matches grouped by kind; " +
        "use the specific search tools or get_account_overview for details.",
      inputSchema: {
        term: searchText.describe("Text to find in record names (at least 2 characters)"),
        limit: z.number().int().min(1).max(SEARCH_MAX).optional()
          .describe(`Maximum matches of each kind (1-${SEARCH_MAX}, default ${SEARCH_DEFAULT})`),
      },
      annotations: { title: "Search accounts, contacts and opportunities", ...READ_ONLY },
    }, guarded("search_sales", async (a: { term: string; limit?: number }, req) => {
      const n = a.limit ?? SEARCH_DEFAULT;
      const [found = {}] = await ctx.backend.searchSales({ term: a.term, limit: n + 1 }, req);
      const group = (key: string, fields: readonly string[]) => {
        const rows = Array.isArray(found[key]) ? (found[key] as unknown[]) : [];
        const records = rows.filter((r): r is SalesRecord => !!r && typeof r === "object" && !Array.isArray(r));
        return { records, page: page(records, fields, n) };
      };
      const accounts = group("accounts", FIELDS.searchAccount);
      const contacts = group("contacts", FIELDS.searchContact);
      const opportunities = group("opportunities", FIELDS.searchOpportunity);
      return {
        rows: accounts.records.length + contacts.records.length + opportunities.records.length,
        reply: json({ accounts: accounts.page, contacts: contacts.page, opportunities: opportunities.page }),
      };
    }));
  }

  // Report search, as the user: only reports in folders shared with them. Running reports is not
  // offered (Salesforce's sobject-reads server can't either). User mode only.
  if (userMode) {
    const REPORT_SEARCH_MAX = Math.min(25, ctx.maxResults);
    const REPORT_SEARCH_DEFAULT = Math.min(10, REPORT_SEARCH_MAX);
    server.registerTool("search_reports", {
      title: "Find Salesforce reports",
      description:
        "Find Salesforce reports I can see, by name, e.g. \"pipeline\" or \"forecast\". Returns report IDs, names, " +
        "folders, descriptions and formats. It doesn't run reports or return their data.",
      inputSchema: {
        nameContains: searchText.optional().describe("Part of the report name (at least 2 characters). Omit to list all"),
        limit: z.number().int().min(1).max(REPORT_SEARCH_MAX).optional()
          .describe(`Maximum reports (1-${REPORT_SEARCH_MAX}, default ${REPORT_SEARCH_DEFAULT})`),
        offset,
      },
      annotations: { title: "Find Salesforce reports", ...READ_ONLY },
    }, run("search_reports", FIELDS.report, (a: { nameContains?: string; limit?: number; offset?: number }, req) =>
      ctx.backend.searchReports({
        ...(a.nameContains ? { nameContains: a.nameContains } : {}),
        limit: (a.limit ?? REPORT_SEARCH_DEFAULT) + 1,
        offset: a.offset ?? 0,
      }, req),
    (a) => a.limit ?? REPORT_SEARCH_DEFAULT));
  }

  // Diagnostic for token exchange: shows which Salesforce user the calls run as. User mode only.
  if (ctx.salesforce) {
    server.registerTool("check_salesforce_access", {
      title: "Check my Salesforce access",
      description:
        "Checks whether my Salesforce user can read every field and object the sales tools need, and lists " +
        "what is missing per tool. If this conversation already has its result, use that instead of calling it. " +
        "Otherwise call it once, before the other sales tools, and keep the result: don't call tools it lists as " +
        "not ok. Call it again only if I ask, my access changed, or a tool says I can't read a field. " +
        "About 15 Salesforce calls.",
      inputSchema: {},
      annotations: { title: "Check my Salesforce access", ...READ_ONLY },
    }, guarded("check_salesforce_access", async (_a: Record<string, never>, req) => {
      const [report = {}] = await ctx.backend.accessCheck(req);
      const routes = Array.isArray(report["routes"]) ? (report["routes"] as SalesRecord[]) : [];
      const tools = new Map<string, Set<string>>();
      for (const r of routes) {
        const route = typeof r?.["route"] === "string" ? r["route"] : "";
        const missing = Array.isArray(r?.["missing"])
          ? (r["missing"] as unknown[]).filter((m): m is string => typeof m === "string")
            .map((m) => m.replace(/[^A-Za-z0-9_. ()]/g, "").slice(0, 120)).filter(Boolean)
          : [];
        for (const tool of ROUTE_TOOLS[route] ?? []) {
          const set = tools.get(tool) ?? new Set<string>();
          missing.forEach((m) => set.add(m));
          tools.set(tool, set);
        }
      }
      const perTool = [...tools.entries()].sort(([a], [b]) => a.localeCompare(b))
        .map(([tool, missing]) => ({ tool, ok: missing.size === 0, missing: [...missing].sort().slice(0, 50) }));
      const blocked = perTool.filter((t) => !t.ok);
      return {
        rows: perTool.length,
        reply: json({
          allToolsAvailable: blocked.length === 0,
          tools: perTool,
          ...(blocked.length
            ? { note: "The listed fields or objects are hidden from your Salesforce user (field-level security or " +
                "object permissions), so these tools fail until your Salesforce admin grants read access." }
            : {}),
        }),
      };
    }));

    server.registerTool("salesforce_whoami", {
      title: "Show my Salesforce identity",
      description:
        "Shows which Salesforce user this connector reads data as, and a few accounts that user can see. " +
        "Use it to check that your Salesforce access is set up correctly.",
      inputSchema: {},
      annotations: { title: "Show my Salesforce identity", ...READ_ONLY },
    }, run("salesforce_whoami", FIELDS.identity, (_a: Record<string, never>, req) => ctx.backend.salesforceIdentity(req)));
  }
}
