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
  customerOwners?: string[];
  isRealTime?: boolean;
  limit?: number;
  offset?: number;
}

export interface ContactFilter {
  ids?: string[];
  email?: string;
  name?: string;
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
  limit?: number;
  offset?: number;
  sortBy?: "id" | "createdDate";
  sortOrder?: "ASC" | "DESC";
}

export interface StageHistoryFilter {
  opportunityIds: string[];
}

/** A record as returned by the entity service. Fields vary by entity; tools pick what they need. */
export type SalesRecord = Record<string, unknown>;

export interface SalesBackend {
  readonly name: "mock" | "live";
  searchCustomers(filter: CustomersFilter, correlationId: string): Promise<SalesRecord[]>;
  searchContacts(filter: ContactFilter, correlationId: string): Promise<SalesRecord[]>;
  searchOpportunities(filter: OpportunityFilter, correlationId: string): Promise<SalesRecord[]>;
  searchStageHistory(filter: StageHistoryFilter, correlationId: string): Promise<SalesRecord[]>;
}

/** A backend failure that is safe to describe to the caller (no internal details). */
export class BackendError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "BackendError";
  }
}
