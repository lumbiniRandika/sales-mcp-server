// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

// In-memory demo data with the same shapes as the sales entity service. Used when
// BACKEND_MODE=mock (the default) until the Choreo backend credentials are available.
// All names and figures are fictitious.

import type {
  ContactFilter,
  CustomersFilter,
  OpportunityFilter,
  SalesBackend,
  SalesRecord,
  StageHistoryFilter,
} from "./types.js";

const owner = (name: string, email: string) => ({ name, email });

const CUSTOMERS: SalesRecord[] = [
  {
    id: "001DEMO00000001AAA", name: "Acme Logistics", industry: "Transportation", subIndustry: "Freight",
    salesRegion: "North America", subRegion: "US East", billingCountry: "United States", accountType: "Customer",
    owner: owner("Alex Morgan", "alex.morgan@example.com"), partnershipLevel: null, arrNow: 420000,
    numberOfOpenOpps: 2, website: "https://acme-logistics.example", status: "Active",
  },
  {
    id: "001DEMO00000002AAA", name: "Globex Bank", industry: "Financial Services", subIndustry: "Retail Banking",
    salesRegion: "EMEA", subRegion: "UK & Ireland", billingCountry: "United Kingdom", accountType: "Customer",
    owner: owner("Priya Shah", "priya.shah@example.com"), partnershipLevel: null, arrNow: 1250000,
    numberOfOpenOpps: 1, website: "https://globex-bank.example", status: "Active",
  },
  {
    id: "001DEMO00000003AAA", name: "Initech Health", industry: "Healthcare", subIndustry: "Providers",
    salesRegion: "APAC", subRegion: "ANZ", billingCountry: "Australia", accountType: "Prospect",
    owner: owner("Sam Lee", "sam.lee@example.com"), partnershipLevel: null, arrNow: 0,
    numberOfOpenOpps: 1, website: "https://initech-health.example", status: "Active",
  },
];

const CONTACTS: SalesRecord[] = [
  {
    id: "003DEMO00000001AAA", name: "Jordan Blake", firstName: "Jordan", lastName: "Blake",
    email: "jordan.blake@acme-logistics.example", title: "CTO", accountId: "001DEMO00000001AAA",
    customerId: "001DEMO00000001AAA", mailingCountry: "United States", isPrimaryContact: true,
    owner: owner("Alex Morgan", "alex.morgan@example.com"),
  },
  {
    id: "003DEMO00000002AAA", name: "Riley Chen", firstName: "Riley", lastName: "Chen",
    email: "riley.chen@globex-bank.example", title: "Head of Integration", accountId: "001DEMO00000002AAA",
    customerId: "001DEMO00000002AAA", mailingCountry: "United Kingdom", isPrimaryContact: true,
    owner: owner("Priya Shah", "priya.shah@example.com"),
  },
  {
    id: "003DEMO00000003AAA", name: "Casey Patel", firstName: "Casey", lastName: "Patel",
    email: "casey.patel@initech-health.example", title: "IT Director", accountId: "001DEMO00000003AAA",
    customerId: "001DEMO00000003AAA", mailingCountry: "Australia", isPrimaryContact: false,
    owner: owner("Sam Lee", "sam.lee@example.com"),
  },
];

const OPPORTUNITIES: SalesRecord[] = [
  {
    id: "006DEMO00000001AAA", name: "Acme Logistics - API Platform Renewal", customerId: "001DEMO00000001AAA",
    stageName: "Negotiation", closeDate: "2026-12-15", arr: 300000, arrType: "Renewal", isWon: false,
    isClosed: false, businessUnit: "Integration", confidence: 70, renewalDelayed: false,
    owner: owner("Alex Morgan", "alex.morgan@example.com"),
  },
  {
    id: "006DEMO00000002AAA", name: "Acme Logistics - IAM Expansion", customerId: "001DEMO00000001AAA",
    stageName: "Discovery", closeDate: "2027-03-31", arr: 120000, arrType: "Upsell", isWon: false,
    isClosed: false, businessUnit: "IAM", confidence: 30, renewalDelayed: false,
    owner: owner("Alex Morgan", "alex.morgan@example.com"),
  },
  {
    id: "006DEMO00000003AAA", name: "Globex Bank - Open Banking", customerId: "001DEMO00000002AAA",
    stageName: "Closed Won", closeDate: "2026-09-30", arr: 1250000, arrType: "New", isWon: true,
    isClosed: true, businessUnit: "Open Banking", confidence: 100, renewalDelayed: false,
    owner: owner("Priya Shah", "priya.shah@example.com"),
  },
  {
    id: "006DEMO00000004AAA", name: "Initech Health - Integration Pilot", customerId: "001DEMO00000003AAA",
    stageName: "Proposal", closeDate: "2027-01-20", arr: 90000, arrType: "New", isWon: false,
    isClosed: false, businessUnit: "Integration", confidence: 50, renewalDelayed: false,
    owner: owner("Sam Lee", "sam.lee@example.com"),
  },
];

const STAGE_HISTORY: SalesRecord[] = [
  {
    opportunityId: "006DEMO00000001AAA", stageName: "Negotiation", createdDate: "2026-11-02T09:15:00Z",
    stages: [
      { stageName: "Discovery", createdDate: "2026-06-10T08:00:00Z" },
      { stageName: "Proposal", createdDate: "2026-09-01T10:30:00Z" },
      { stageName: "Negotiation", createdDate: "2026-11-02T09:15:00Z" },
    ],
  },
  {
    opportunityId: "006DEMO00000003AAA", stageName: "Closed Won", createdDate: "2026-09-30T16:00:00Z",
    stages: [
      { stageName: "Discovery", createdDate: "2026-02-14T08:00:00Z" },
      { stageName: "Proposal", createdDate: "2026-05-20T11:00:00Z" },
      { stageName: "Negotiation", createdDate: "2026-08-12T13:45:00Z" },
      { stageName: "Closed Won", createdDate: "2026-09-30T16:00:00Z" },
    ],
  },
];

const text = (record: SalesRecord, field: string) => String(record[field] ?? "").toLowerCase();
const ownerEmail = (record: SalesRecord) => {
  const value = record["owner"];
  return value && typeof value === "object" ? String((value as { email?: unknown }).email ?? "").toLowerCase() : "";
};
const inList = (values: string[] | undefined, actual: string) =>
  !values?.length || values.some((v) => v.toLowerCase() === actual);

function page<T>(items: T[], limit = 100, offset = 0): T[] {
  return items.slice(offset, offset + limit);
}

export class MockBackend implements SalesBackend {
  readonly name = "mock" as const;

  async searchCustomers(f: CustomersFilter): Promise<SalesRecord[]> {
    const nameLike = f.customerNameLike?.replaceAll("%", "").toLowerCase();
    const result = CUSTOMERS.filter((c) =>
      (!f.ids?.length || f.ids.includes(String(c["id"]))) &&
      (!nameLike || text(c, "name").includes(nameLike)) &&
      inList(f.salesRegions, text(c, "salesRegion")) &&
      inList(f.industries, text(c, "industry")) &&
      inList(f.billingCountries, text(c, "billingCountry")) &&
      inList(f.customerOwners, ownerEmail(c)));
    return page(result, f.limit, f.offset);
  }

  async searchContacts(f: ContactFilter): Promise<SalesRecord[]> {
    const result = CONTACTS.filter((c) =>
      (!f.ids?.length || f.ids.includes(String(c["id"]))) &&
      (!f.email || text(c, "email") === f.email.toLowerCase()) &&
      (!f.name || text(c, "name").includes(f.name.toLowerCase())));
    return page(result, f.limit, f.offset);
  }

  async searchOpportunities(f: OpportunityFilter): Promise<SalesRecord[]> {
    const nameContains = f.nameContains?.toLowerCase();
    const result = OPPORTUNITIES.filter((o) =>
      (!f.ids?.length || f.ids.includes(String(o["id"]))) &&
      (!f.customerIds?.length || f.customerIds.includes(String(o["customerId"]))) &&
      (!nameContains || text(o, "name").includes(nameContains)) &&
      (f.isClosed === undefined || o["isClosed"] === f.isClosed) &&
      (!f.isOnlyActiveOpportunities || o["isClosed"] === false));
    return page(result, f.limit, f.offset);
  }

  async searchStageHistory(f: StageHistoryFilter): Promise<SalesRecord[]> {
    return STAGE_HISTORY.filter((h) => f.opportunityIds.includes(String(h["opportunityId"])));
  }
}
