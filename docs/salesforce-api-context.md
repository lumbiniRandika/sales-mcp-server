# Salesforce's `api-context` MCP server: tools and the APIs behind them

Salesforce's hosted **Metadata API Context** server (`platform/salesforce-api-context`): what its tools
do, which Salesforce API calls give the same information, and what replacing it would take.

Last updated: 2026-12-07. Companion to [sobject-reads-parity.md](sobject-reads-parity.md).

Sources (read 2026-12-07):

- [Quick Start: Metadata API Context MCP Tools](https://developer.salesforce.com/docs/platform/api-metadata/guide/meta-salesforce-api-mcp-intro.html)
- [describeMetadata()](https://developer.salesforce.com/docs/platform/api-metadata/references/utility-calls/meta-describe.html)
- [describeValueType()](https://developer.salesforce.com/docs/platform/api-metadata/references/utility-calls/meta-describevaluetype.html)
- [DescribeValueTypeResult](https://developer.salesforce.com/docs/platform/api-metadata/references/result-objects/meta-describevaluetyperesult.html)

## What it is

- **Purpose:** reference information about Salesforce **metadata types** (CustomObject, ApexClass,
  Flow and so on): their fields, valid values, constraints and examples. It helps an AI assistant write
  valid metadata XML for deployments. Developer tooling: it returns no sales data (accounts, contacts,
  opportunities).
- **Status:** beta, under Salesforce's Beta Services Terms.
- **Hosting:** runs in Salesforce, like `sobject-reads`. Salesforce says it "might make API calls to
  your org", which count against the org's API quota.
- **Editions:** Professional, Enterprise, Unlimited, Developer, sandbox and scratch orgs with API
  enabled.
- **Not documented:** each tool's parameters, and which Salesforce APIs the hosted server calls.

## Tools and the matching Salesforce API calls

Salesforce doesn't say what the hosted server calls. The "Salesforce API" column is the closest
documented call that returns the same information: our mapping, not Salesforce's.

| `api-context` tool | What it does (Salesforce's description) | Salesforce API that gives the same information | Calls |
|---|---|---|---|
| `search_metadata_types` | Searches metadata type names for a string; returns matching types | Metadata API `describeMetadata(apiVersion)`: every metadata type available in the org (type names, file suffixes). Filter the names in our code | 1 (cacheable: the list changes only with the API version) |
| `get_metadata_type_fields` | Field names and field-column metadata for a metadata type | Metadata API `describeValueType("{http://soap.sforce.com/2006/04/metadata}<Type>")`, API 33.0+. Returns `DescribeValueTypeResult`: the type's fields, its parent field, and whether it supports create, read, update and delete through Metadata API | 1 per type |
| `get_metadata_type_fields_properties` | Properties of one field | The same `describeValueType()` result, one field of it. Each `ValueTypeField` has `name`, `soapType`, `valueRequired`, `minOccurs`, `isForeignKey`, `foreignKeyDomain`, `isNameField`, `picklistValues` (value, label, active, default) and nested `fields` | 0 extra if the type's result is reused |
| `get_metadata_type_sections` | Valid context sections for a metadata type | **No org API.** The "sections" (examples, constraints, usage notes) are documentation content, apparently from the Metadata API Developer Guide | — |
| `get_metadata_type_context` | Context for the requested sections | **No org API.** As above: we'd have to bundle and maintain the documentation ourselves | — |

### How the calls work

- Both are **Metadata API SOAP** calls (`describeMetadata()`, `describeValueType()`), not REST. The
  entity service's Salesforce client is REST-only today, so it would need a SOAP client for these.
- **Permissions:** both need **Modify Metadata Through Metadata API Functions** or **Modify All Data**
  on the calling user (from the pages above). Salesforce recommends the first when the user needs
  metadata but not data.
- **Data sensitivity:** the results are metadata type definitions, the same for every org on an API
  version, plus the list of types the org has. No customer records.

## What replacing it would take

| Option | What it means | Assessment |
|---|---|---|
| **A. Keep Salesforce's `api-context` server** for the role that uses it | No build. Salesforce hosts it; reads run as the user | **Recommended.** It returns platform reference data, not customer data, and two of its five tools need documentation content no org API exposes |
| B. Add tools to this MCP server, role-gated | Up to 3 tools (`search_metadata_types`, `get_metadata_type_fields`, field properties) behind new entity-service routes with a new SOAP client | Changes the deployed entity service further. Users of that role need Modify Metadata Through Metadata API Functions, which also lets them deploy metadata from other tools. Sections and context can't be matched |
| C. A separate metadata MCP server | Same tools as B in their own service | Same permission and coverage problems as B, plus another service to run. Metadata isn't sales data, so it doesn't belong in the sales entity service either way |

If B or C is chosen anyway:

- **In user mode:** each user of that role needs the Modify Metadata permission in Salesforce.
- **In integration mode:** the integration user would need it, and every user of the tool would
  borrow it. Not recommended.
- **Caching:** cache `describeMetadata()` per API version and `describeValueType()` per type. The
  results don't depend on the user.
- **Documentation:** the sections and context tools need the Metadata API documentation bundled and
  kept up to date.

## Roles

One MCP server can serve both roles: it already reads the caller's Asgardeo groups, so it can show
and allow a different tool set per role (see the `REQUIRED_GROUPS` check in `src/auth.ts`). Two
servers are only needed for separate Salesforce connections or full separation of the two roles.

| Current server | Replacement |
|---|---|
| `sobject-reads` | This MCP server (see [sobject-reads-parity.md](sobject-reads-parity.md)) |
| `api-context` | Option A (keep it), unless a requirement rules it out |

## Open questions

- Why does `api-context` need replacing (governance, cost, audit, the beta status)? The answer
  decides between A and B or C.
- Which Asgardeo groups map to each role today?
- Does anyone in the `api-context` role already have Modify Metadata Through Metadata API Functions?
