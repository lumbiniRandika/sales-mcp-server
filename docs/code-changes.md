# Code changes: per-user Salesforce reads

The changes made to the sales entity service and the Sales MCP server for per-user Salesforce
access, the new read tools, and hardening. Written 2026-12-08.

| Repository | Branch | Compared with | State |
|---|---|---|---|
| `digiops-sales/sales-entity-service` | `sales-mcp` | `origin/main` | 5 commits pushed; more changes uncommitted |
| `sales-mcp-server` | `main` | `16ccbf0 new logging` | All changes uncommitted |

Related docs: [sobject-reads-parity.md](sobject-reads-parity.md) (tools compared with Salesforce's
`sobject-reads`), [salesforce-api-context.md](salesforce-api-context.md) (the `api-context` server).

## How the pieces fit

```
Claude ──(Asgardeo token)──▶ Sales MCP server ──(token exchange)──▶ Salesforce: user's token
                                   │
                                   └─ POST /as-user/* ──(gateway token + X-Salesforce-Token)──▶ entity service ──(user's token)──▶ Salesforce
```

In user mode (`SF_AUTH_MODE=user`) every read runs as the signed-in user, so Salesforce applies
their sharing rules, object permissions and field-level security. Integration mode (the default)
works as before, with the integration user.

---

## Sales entity service

### Committed on `sales-mcp`

| Commit | Change |
|---|---|
| `cf946a70` add per user api paths | Per-user token support and the first `/as-user` routes |
| `b29fc852` update dockerfile | **Test only; revert before the PR.** `golang:1.27-alpine`, `alpine:3.25` plus `apk upgrade`, to pass Trivy in the test org |
| `e1472c52` add ownerIds filter for opportunities and customers | `ownerIds` filter |
| `39604691` add recent records and search endpoints | `/as-user/whoami` (extended), `/as-user/recent`, `/as-user/search` |
| `24038de3` add per-user endpoints for opportunity line items, contacts, and activities | Three more `/as-user` routes |
| `2643284c` Add access check functionality for per-user routes | The review fixes and the field-access check below |
| `7860c849` Revert "update dockerfile" | Undoes `b29fc852`; the Dockerfile matches `main` again |

#### Per-user token (`salesforce/user_token.go`, `salesforce/client.go`)

- `WithUserToken`, `HasUserToken`, `userTokenFrom`: carry the user's Salesforce token on the request
  context. An empty token counts as none.
- `doAccept`, the single path for every Salesforce call:
  - with a user token: sends it as `Authorization: Bearer`, needs only `BaseURL` and `APIVersion`, and
    on 401 returns `ErrUserTokenRejected`, never refreshing it or falling back to the integration
    token;
  - without one: unchanged (integration token, refresh and retry on 401).
- `UserInfo`: Salesforce `/services/oauth2/userinfo`, plus one SOQL query on the caller's own `User`
  record for role, profile and manager (validated ID). If that query fails, the base identity is
  still returned.

#### `/as-user` route group (`service/as_user.go`, `service/server.go`)

- Middleware `requireSalesforceToken`: reads `X-Salesforce-Token` (missing or blank:
  `401 SALESFORCE_TOKEN_MISSING`), puts it on the context, and tags request log lines `asUser: true`.
  The token is never logged.
- A token Salesforce rejects: `401 SALESFORCE_TOKEN_REJECTED`. The MCP server then exchanges for a
  new one once.
- Read-only: no create, update, batch, sync or file route is registered under `/as-user` (404).
- Routes backed by shared describe caches (MEDDPICC, lead columns, field structure, reports) are left
  out, because those caches aren't keyed per user.

| Route | Handler | Notes |
|---|---|---|
| `POST /as-user/customer-search` | existing | Always real-time (Salesforce): the sync database has no per-user sharing |
| `POST /as-user/contacts/search` | existing | |
| `POST /as-user/opportunities/search` | existing | |
| `POST /as-user/opportunities/stage-history/search` | existing | |
| `POST /as-user/opportunity-line-items/search` | existing | `opportunityId` required (400 without a valid one) |
| `POST /as-user/opportunity-contacts/search` | existing | |
| `POST /as-user/opportunities/activities/search` | existing | Subjects only; the activity-text route has no per-user variant |
| `POST /as-user/whoami` | new | userinfo plus role, profile, manager (2 Salesforce calls) |
| `POST /as-user/recent` | new | `RecentlyViewed`; object allow-listed (Account, Contact, Opportunity); limit 1-25, default 10 |
| `POST /as-user/search` | new | One SOSL search over account, contact and opportunity names; term 2-100 characters, escaped; limit 1-20 per object, default 5; standard fields only |

#### `ownerIds` filter (`salesforce/soql.go`, `customer.go`, `opportunity.go`, `types/`)

- On `OpportunityFilter` and `CustomersFilter`: `OwnerId IN (...)`, at most 50 IDs, each validated.
- Customer search on the integration route needs `isRealTime: true` (400 otherwise): the sync table
  has no owner ID.

#### New files

`salesforce/user_token.go`, `salesforce/sales_search.go`, `service/as_user.go`,
`service/sales_search.go`, `types/sales_search.go`, `types/salesforce_identity.go`, and tests
`salesforce/user_token_test.go`, `salesforce/owner_filter_test.go`, `salesforce/sales_search_test.go`,
`service/as_user_test.go`. `openapi.yaml` and `.claude/docs/API-CONTRACT.md` document every route.

### Committed in `2643284c`

#### Review fixes (keep)

- **Search term kept out of logs** (`salesforce/sales_search.go`): a failed search's error used to
  carry the request URL, which contains the term, and the handler logs the error. Search errors are
  now wrapped (`searchError`) so their text is only "salesforce search failed: status N";
  `errors.Is` and `errors.As` still see the original. Test: `TestSearchSales_ErrorsDoNotCarryTheTerm`.
- **Integration routes answer bad filters as before** (`service/customer.go`, `service/opportunity.go`):
  an invalid filter value (e.g. a malformed ID) is 400 only on `/as-user`. The integration routes keep
  their 500, as on `main`. Test: `TestIntegrationRoutes_InvalidFilterStays500`.

#### Field-access check

Keep it, or later replace it with a Salesforce permission set for connector users.

- `POST /as-user/access-check` (`salesforce/access_check.go`, `types/access_check.go`): parses the
  per-user routes' own SOQL, describes each object as the caller (following lookups and child
  relationships), and lists per route the fields and objects the caller can't read. One describe call
  per object, about 15.
- `403 SALESFORCE_FIELD_ACCESS`: on `/as-user`, a Salesforce `INVALID_FIELD` or `INVALID_TYPE` becomes
  a 403 naming the field instead of a 500. `userTokenRejected` was renamed `asUserError` and handles
  both cases, in every `/as-user` handler.
- To support the check, the activity and stage-history SOQL moved into constants (`taskSelect`,
  `eventSelect`, `emailSelect`, `activityScopeSelect`, `stageHistorySelect`). The query text is
  unchanged.
- `Client` interface: `CheckAccess` added.

### Uncommitted: per-user report search

| Route | Body | Response | Notes |
|---|---|---|---|
| `POST /as-user/reports/search` | `{nameContains?, limit?, offset?}` | `ReportSummary[]` | SOQL on `Report` as the caller, so only reports in folders shared with them. `nameContains` 2-100 characters (LIKE-escaped, not logged) or empty for all; `limit` 1-50, default 20; `offset` 0-2000 |

- New files: `salesforce/user_report.go`, `service/user_report.go`, `types/user_report.go`, tests
  `salesforce/user_report_test.go`. Edited: `salesforce/client.go` (two interface methods),
  `service/as_user.go` (two routes; the header comment no longer lists reports as cached),
  `salesforce/access_check.go` (`reports/search` route), `service/as_user_test.go`, `openapi.yaml`,
  `.claude/docs/API-CONTRACT.md`.
- No per-user report run: running reports isn't a capability of Salesforce's `sobject-reads` server,
  which this connector replaces. A `/as-user/reports/run` route was built and then removed.
- The integration report routes (`GET /reports`, `/reports/:id/describe`, `/run`, `/run.xlsx`) and
  `salesforce/report.go` are unchanged.
- Not exposed per user: report run, describe and the xlsx export.

### Effect on the existing integration routes

| Change | Effect without `X-Salesforce-Token` |
|---|---|
| `doAccept` | None: every new branch needs a user token |
| `ownerIds` | None unless a caller sends it |
| Handler error branches (`asUserError`, line-item check, forced real-time) | None: each needs a user token |
| Filter-error 400 | None after the uncommitted fix |
| SOQL constants (uncommitted) | None: same query text |
| `X-Salesforce-Token` sent to an integration route | Ignored: only the `/as-user` middleware reads it |

The existing test files are unchanged and all pass (`go test -count=1 ./...`).

---

## Sales MCP server (all uncommitted)

### Per-user mode

- `src/config.ts`: `SF_AUTH_MODE` (`integration` default, or `user`). In user mode the backend path
  prefix is `/as-user` and every request must carry the user's Salesforce token.
- `src/salesforceSession.ts` (new): RFC 8693 token exchange of the caller's Asgardeo token for their
  Salesforce token, through the Salesforce External Client App and Apex handler.
  - cached per user for `SF_TOKEN_TTL_SECONDS` (default 600, max 1800); the cache key is a hash of
    the subject;
  - concurrent calls for one user share one exchange;
  - the Salesforce user ID is read from the response's `id` URL (validated `005…`);
  - errors are logged, and the user sees a generic message.
- `src/backend/live.ts`:
  - sends `X-Salesforce-Token` in user mode only, and fails closed if it's missing (never the
    integration user);
  - `401 SALESFORCE_TOKEN_REJECTED` → `SalesforceTokenRejectedError` → exchange once more and retry;
  - `403 SALESFORCE_FIELD_ACCESS` → `SalesforceFieldAccessError` naming the field (only API-name
    characters kept);
  - wraps single-object responses (`whoami`, `search`, `access-check`).
- `correlationId` header on every backend call: already in `16ccbf0`; unchanged.

### Tools (`src/tools.ts`)

| Tool | Mode | New or changed |
|---|---|---|
| `search_customers` | both | Changed: `ownedByMe` (user mode); `ownerEmails` sent as `customerOwnersAnyRole` on the Salesforce path; `realTime` hidden in user mode (always real-time) |
| `search_contacts` | both | Unchanged |
| `search_opportunities` | both | Changed: `ownedByMe` (user mode) |
| `get_opportunity_stage_history` | both | Unchanged |
| `get_account_overview` | both | New: account, contacts and opportunities in one call (3 backend requests) |
| `get_opportunity_overview` | both | New: opportunity, line items (no commission), contact roles and latest activity (subjects only) in one call (4 backend requests) |
| `get_recent_records` | user | New |
| `search_sales` | user | New |
| `salesforce_whoami` | user | New: diagnostic for the token exchange |
| `check_salesforce_access` | user | New: tied to the access-check decision |
| `search_reports` | user | New: reports the user can see, by name (`POST /as-user/reports/search`) |

Shared changes:

- `guarded()` wraps every tool: per-minute and daily limits, the Salesforce session, error mapping and
  one audit line per call. A multi-request tool counts once.
- Tools ask for one more record than they show, so `truncated` is accurate.
- Field allow-lists per entity; nested `owner`, `manager` and `product` reduced to a few keys; text
  capped at 300 characters.
- `term` added to the redacted log arguments.

### Server instructions (`src/server.ts`)

`instructionsFor(userMode)`: in user mode, Claude is told to use an existing `check_salesforce_access`
result if the conversation has one, otherwise to call it once, and not to call tools it lists as
blocked. Integration mode keeps the old instructions. Tied to the pending access-check decision.

### Hardening

- `src/auth.ts`:
  - tokens must be RS256 and `typ: at+jwt`;
  - `aud` must be the MCP resource URL;
  - `azp` must be the connector's own client ID, so other Asgardeo apps are refused.

  Before: `aud` could be the client ID, and RS256, PS256 and ES256 were all accepted. Tokens that
  only carry the client ID in `aud` are now refused.
- `src/httpSecurity.ts` (new): security headers on every response, and an origin check on the MCP
  path. Requests with a disallowed `Origin` are refused; requests without one pass. New setting
  `ALLOWED_ORIGINS`.
- `src/rateLimit.ts`: `DailyLimiter`, a per-user daily cap (`DAILY_CALL_LIMIT`, default 100), in
  memory per replica.
- `src/index.ts`: logs the Salesforce mode and settings at startup (no secrets).

### Build and dependencies

- `Dockerfile`: dependencies are installed in a separate stage, and npm, npx, yarn and corepack are
  removed from the runtime image (fixes the Trivy finding in npm's bundled `cross-spawn`).
- `package.json`: `cross-spawn` override 7.1.2; Node `>=24`.

### New settings

| Variable | Default | Purpose |
|---|---|---|
| `SF_AUTH_MODE` | `integration` | `user` turns on per-user reads |
| `SF_TOKEN_URL`, `SF_CLIENT_ID`, `SF_CLIENT_SECRET` | none (required in user mode) | Salesforce token exchange endpoint and External Client App credentials |
| `SF_SUBJECT_TOKEN_TYPE` | `jwt` | Type of the Asgardeo token sent (`jwt` or `access_token`) |
| `SF_SCOPE` | `api` | Scope requested in the exchange |
| `SF_TOKEN_TTL_SECONDS` | 600 | How long an exchanged token is reused (60-1800) |
| `SF_TIMEOUT_MS` | 10000 | Exchange timeout |
| `DAILY_CALL_LIMIT` | 100 | Tool calls per user per UTC day (0 = off) |
| `ALLOWED_ORIGINS` | none | Browser origins allowed to call the MCP endpoint |

### Tests and docs

- `test/user-mode.test.mjs` and `test/hardening.test.mjs` (new), `test/server.test.mjs` (updated):
  88 tests pass.
- `README.md`, `.env.example`, and `docs/` (this file, the `sobject-reads` comparison, the
  `api-context` analysis).

---

## Before the PRs

1. Commit the per-user report search (uncommitted) once reviewed.
2. ~~Revert `b29fc852`~~: done in `7860c849`.
3. Consider an env flag that registers `/as-user` only when enabled, and splitting the entity-service
   PR (per-user plumbing; discovery routes; opportunity routes).
4. Smoke-test the integration routes on the deployed branch and compare with `main`.
5. Get Digital Ops' agreement for the new and changed endpoints, with a board 550 Task.
6. Update the threat model: new tools, token exchange, `ownedByMe`, logging, the auth changes.
7. Commit the MCP server changes. Nothing is committed without your go-ahead.
