# Sales MCP tools compared with Salesforce's `sobject-reads` MCP server

How the Sales MCP server's tools compare with Salesforce's hosted read-only MCP server
([`platform/sobject-reads`](https://developer.salesforce.com/docs/platform/hosted-mcp-servers/references/reference/sobject-reads.html)),
which entity-service routes each tool uses, and what still has to be built.

Last updated: 2026-12-07.

## Design choice: curated tools, not raw queries

Salesforce's server gives the agent open SOQL and SOSL and a schema browser. Ours deliberately
does not. Every tool is a fixed, read-only operation with validated inputs, a field allow-list,
text capped at 300 characters, result caps and per-user limits. That keeps the threat model's
position that the model can only call fixed operations, so a prompt injection can't turn into
"query any field of any object the user can see".

We match `sobject-reads` on **capability** (the questions a user can ask), not on mechanism. Like
`sobject-reads`, user mode (`SF_AUTH_MODE=user`) runs every read as the signed-in user, so
Salesforce applies their sharing rules, object permissions and field-level security.

## `sobject-reads` tools and our equivalents

The Salesforce page names only `soqlQuery`; the other tools are described here by what they do.

| `sobject-reads` tool | What it does | Our equivalent | Status |
|---|---|---|---|
| Schema describe | No argument: index of queryable objects. With an object name: its fields, types, picklists and relationships | None; each tool's description carries its fields | **Not planned** (curated tools) |
| `soqlQuery` | Runs any SOQL query | `search_customers`, `search_contacts`, `search_opportunities`, `get_opportunity_stage_history` | **Covered** with fixed queries. Add filters as real questions need them |
| SOSL search | Text search across several objects at once | `search_sales` (user mode only) | **Done** |
| Current user | ID, name, email, role, profile, manager, local time, time zone | `salesforce_whoami` | **Done** |
| Recently viewed | The user's recently viewed or changed records of one object type | `get_recent_records` (user mode only) | **Done** |
| Related records | Child records of a parent record through a relationship | `get_account_overview` (account → contacts, opportunities), `get_opportunity_overview` (opportunity → line items, contact roles, activity) | **Done** for accounts and opportunities |
| *(no equivalent)* | "My records" | `ownedByMe` on `search_opportunities` and `search_customers` | **Done** |
| `soqlQuery` on `Report` | List the reports the user can see | `search_reports` (user mode only) | **Done**: lists reports; running them isn't a `sobject-reads` capability, so it isn't offered |

## Tools and entity-service routes

All routes are `POST` on the sales entity service. In user mode the MCP server calls the
`/as-user` variant and sends the user's Salesforce token in `X-Salesforce-Token`.

### Existing or done

| MCP tool | Entity route (user mode) | Integration route | Salesforce API calls per tool call |
|---|---|---|---|
| `search_customers` (with `ownedByMe`) | `/as-user/customer-search` | `/customer-search` | 1 (0 on the synced-database path) |
| `search_contacts` | `/as-user/contacts/search` | `/contacts/search` | 1 |
| `search_opportunities` (with `ownedByMe`) | `/as-user/opportunities/search` | `/opportunities/search` | 1 |
| `get_opportunity_stage_history` | `/as-user/opportunities/stage-history/search` | `/opportunities/stage-history/search` | 1, rarely more for long histories |
| `get_account_overview` | The three search routes above, in parallel | Same, integration routes | 3 (counts once against the MCP limits) |
| `get_opportunity_overview` | `/as-user/opportunities/search`, `/as-user/opportunity-line-items/search`, `/as-user/opportunity-contacts/search`, `/as-user/opportunities/activities/search`, in parallel | Same, integration routes | 7: 1 + 1 + 1 + 4 for activity (opportunity scope, Task, Event, EmailMessage); 3 with `activityLimit: 0`. Counts once against the MCP limits |
| `salesforce_whoami` (user mode only) | `/as-user/whoami` | — | 2 (userinfo plus one `User` query) |
| `get_recent_records` (user mode only) | `/as-user/recent` | — | 1 (`RecentlyViewed` SOQL) |
| `search_sales` (user mode only) | `/as-user/search` | — | 1 (SOSL) |
| `search_reports` (user mode only) | `/as-user/reports/search` | — | 1 (SOQL on `Report`) |

Contract changes behind the "done" rows (additive):

- **`ownerIds`** on `OpportunityFilter` and `CustomersFilter`: Salesforce User IDs, `OwnerId IN (...)`,
  at most 50, each validated (400 on a bad ID per user; the integration routes keep their 500). On customer search it needs `isRealTime: true`;
  `/as-user` is always real-time. `ownedByMe` sends the caller's ID, taken from the token-exchange
  response, so it costs no extra call.
- **`/as-user/whoami`** returns `userId`, `organizationId`, `username`, `name`, `email`, `timeZone`,
  `locale`, `role`, `profile` and `manager`. The last three are null when the caller can't read them.
- **`ownerEmails`** on `search_customers` is sent as `customerOwnersAnyRole` on the Salesforce path,
  because the entity service applies `customerOwners` on its synced-database path only. On that path
  it matches the account owner, renewal manager or field sales owner.

Token exchange adds one call per user per `SF_TOKEN_TTL_SECONDS` (default 600), not one per tool call.

### How the two discovery tools work

- **`get_recent_records`**: input `object` (`Account` | `Contact` | `Opportunity`) and `limit`
  (default 10, max 20). The entity service runs
  `SELECT Id, Name, Type, LastViewedDate FROM RecentlyViewed WHERE Type = '<object>' ORDER BY LastViewedDate DESC`
  as the caller; `object` is allow-listed, never free text. Returns IDs and names; Claude follows up
  with the search tools for details.
- **`search_sales`**: input `term` (2 to 100 characters, no wildcards) and `limit` per kind (default 5,
  max 15). The entity service builds
  `FIND {<escaped term>} IN NAME FIELDS RETURNING Account(...), Contact(...), Opportunity(...)` with
  fixed, standard-only field lists and a `LIMIT` per object. SOSL reserved characters are escaped and
  control characters dropped; the model never writes SOSL. The term is not logged by either service.
- Both are user mode only, and both ask for one more record than shown so `truncated` is accurate.
- The MCP server's maximums (20 and 15) sit below the entity service's caps (25 and 20) for that
  reason.

## Not planned

| `sobject-reads` capability | Why not |
|---|---|
| Open SOQL | Would bypass the field allow-list, caps and the fixed-operation design (see the top of this page) |
| Schema describe | Only useful with open SOQL. Curated tools describe their own fields |
| Objects beyond sales (Cases and others) | Out of scope for this connector. Add an object only for a real need |
| Related records for any relationship | `get_account_overview` and `get_opportunity_overview` cover the account and opportunity cases. Add more fixed overviews as needed, not a generic traversal |
| Activity text (email bodies, task and event notes) | Bulky, personal, and the most likely place for injected instructions. `get_opportunity_overview` returns subjects only; the text route has no `/as-user` variant |
| Routes backed by shared describe caches (MEDDPICC, lead columns, field structure) under `/as-user` | Those caches are shared across users in the entity service; they must be keyed per user first, or one user's field visibility could leak to another |

## Open items

- **Field-level security.** The fixed queries select fields the integration user can see. A user
  without read access to one of them makes the whole query fail. In `partialsb` the sales test user
  can't read `Opportunity.Opportunity_Owning_BU__c`, `Opportunity.Primary_Partner_Name__c`,
  `Account.Primary_Partner_Name2__c`, `Contact.State__c` or the `Project_Contact__c` object (the
  fields exist; an admin token sees them all). Fix: a permission set for connector users granting read
  on what `check_salesforce_access` reports. Check production with a typical sales user before rollout.
  Such a failure is now `403 SALESFORCE_FIELD_ACCESS` naming the field, and the tool's error points the
  user to `check_salesforce_access` (`POST /as-user/access-check`, about 15 describe calls).
- **Endpoint agreement.** New and changed entity routes need Digital Ops' agreement and a board 550
  Task before the PR.
- **Threat model.** Add `get_recent_records`, `search_sales`, `get_account_overview`, `get_opportunity_overview`,
  `search_reports` and `ownedByMe` to
  the tool list and data-flow rows.
