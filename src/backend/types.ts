// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

// Request filters follow the sales entity service OpenAPI contract
// (wso2-enterprise/digiops-sales, sales-entity-service/openapi.yaml). Only the
// fields the MCP tools use are listed; the service accepts more.

export interface CustomersFilter {
  ids?: string[];
  customerNameLike?: string;
  salesRegions?: string[];
  industries?: string[];
  billingCountries?: string[];
  /** Account owner emails. Applied by the entity service on the synced-database path only. */
  customerOwners?: string[];
  /** Emails matching the account owner, renewal manager or field sales owner (Salesforce path only). */
  customerOwnersAnyRole?: string[];
  /** Salesforce User IDs of the account owner (Salesforce path only). */
  ownerIds?: string[];
  isRealTime?: boolean;
  limit?: number;
  offset?: number;
}

export interface ContactFilter {
  ids?: string[];
  email?: string;
  name?: string;
  accountId?: string;
  limit?: number;
  offset?: number;
  sortBy?: "id" | "createdDate" | "email" | "name" | "country";
  sortOrder?: "ASC" | "DESC";
}

export interface OpportunityFilter {
  ids?: string[];
  customerIds?: string[];
  nameContains?: string;
  isClosed?: boolean;
  isOnlyActiveOpportunities?: boolean;
  /** Salesforce User IDs of the opportunity owner. */
  ownerIds?: string[];
  limit?: number;
  offset?: number;
  sortBy?: "id" | "createdDate";
  sortOrder?: "ASC" | "DESC";
}

export interface StageHistoryFilter {
  opportunityIds: string[];
}

export interface RecentRecordsFilter {
  object: "Account" | "Contact" | "Opportunity";
  limit: number;
}

export interface SalesSearchFilter {
  term: string;
  /** Maximum matches per object. */
  limit: number;
}

/** Line items (products) on one opportunity. */
export interface LineItemFilter {
  opportunityId: string;
  limit?: number;
  offset?: number;
}

/** Contact roles on one opportunity. */
export interface OpportunityContactFilter {
  opportunityId: string;
  limit?: number;
  offset?: number;
}

/** Tasks, events and emails (subjects only) on opportunities, newest first. */
export interface ActivityFilter {
  opportunityIds: string[];
}

/** Reports the user can see, by name (user mode only). */
export interface ReportSearchFilter {
  nameContains?: string;
  limit: number;
  offset: number;
}

/** A record as returned by the entity service. Fields vary by entity; tools pick what they need. */
export type SalesRecord = Record<string, unknown>;

/** Per-call context sent with every entity-service request. */
export interface BackendRequest {
  /** Sent as the correlationId header; the same value as the request ID in the logs. */
  correlationId: string;
  /** The user's Salesforce access token from token exchange (user mode only). Never logged. */
  salesforceToken?: string;
  /** The Salesforce User ID behind salesforceToken, from the token exchange (user mode only). */
  salesforceUserId?: string;
}

export interface SalesBackend {
  searchCustomers(filter: CustomersFilter, req: BackendRequest): Promise<SalesRecord[]>;
  searchContacts(filter: ContactFilter, req: BackendRequest): Promise<SalesRecord[]>;
  searchOpportunities(filter: OpportunityFilter, req: BackendRequest): Promise<SalesRecord[]>;
  searchStageHistory(filter: StageHistoryFilter, req: BackendRequest): Promise<SalesRecord[]>;
  searchLineItems(filter: LineItemFilter, req: BackendRequest): Promise<SalesRecord[]>;
  searchOpportunityContacts(filter: OpportunityContactFilter, req: BackendRequest): Promise<SalesRecord[]>;
  /** One record { opportunityId, activities } per opportunity. */
  searchActivities(filter: ActivityFilter, req: BackendRequest): Promise<SalesRecord[]>;
  /** User mode only: who the Salesforce token belongs to (diagnostic tool for testing token exchange). */
  salesforceIdentity(req: BackendRequest): Promise<SalesRecord[]>;
  /** User mode only: the user's recently viewed records of one type. */
  recentRecords(filter: RecentRecordsFilter, req: BackendRequest): Promise<SalesRecord[]>;
  /** User mode only: one record { routes: [{ route, ok, missing }], describeCalls }. */
  accessCheck(req: BackendRequest): Promise<SalesRecord[]>;
  /** User mode only: one record { accounts, contacts, opportunities } with the matches. */
  searchSales(filter: SalesSearchFilter, req: BackendRequest): Promise<SalesRecord[]>;
  /** User mode only: report summaries { id, name, folderName, description, format, lastRunDate }. */
  searchReports(filter: ReportSearchFilter, req: BackendRequest): Promise<SalesRecord[]>;
}

/** A backend failure that is safe to describe to the caller (no internal details). */
export class BackendError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "BackendError";
  }
}

/**
 * The entity service reported that Salesforce rejected the user's token (expired or revoked session,
 * deactivated user). The caller drops its cached token and exchanges again once.
 */
export class SalesforceTokenRejectedError extends BackendError {
  constructor() {
    super("Salesforce rejected your session", 401);
    this.name = "SalesforceTokenRejectedError";
  }
}

/** Entity-service error code (JSON body field "code") meaning Salesforce rejected X-Salesforce-Token. */
export const SALESFORCE_TOKEN_REJECTED = "SALESFORCE_TOKEN_REJECTED";

/** The entity service's 403 code: the user's Salesforce access hides a field or object the query needs. */
export const SALESFORCE_FIELD_ACCESS = "SALESFORCE_FIELD_ACCESS";

/** Field-level security or object permissions hide something a tool's query selects. */
export class SalesforceFieldAccessError extends BackendError {
  constructor(readonly missing: string | undefined) {
    super(
      `Your Salesforce user can't read ${missing ? `${missing}, which` : "a field or object that"} this request needs. ` +
        "Ask your Salesforce admin for read access. The check_salesforce_access tool lists everything that's missing.",
      403,
    );
    this.name = "SalesforceFieldAccessError";
  }
}
