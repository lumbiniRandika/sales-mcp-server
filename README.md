# Sales MCP Server

Remote MCP server (Streamable HTTP) that gives Claude **read-only** WSO2 sales data. Users sign in
with Asgardeo. Every read runs as the user's own Salesforce user, so Salesforce applies their
sharing rules, object permissions and field-level security.

```
Claude ──(Asgardeo token)──► MCP server ──(token exchange)──► Salesforce: the user's token
                                │
                                └──(Choreo app token + X-Salesforce-Token)──► sales entity service /as-user/* ──► Salesforce
```

There is no fallback: if the token exchange fails, the tool returns an error and nothing is sent to
the entity service.

## Tools

All tools call the entity service's `/as-user` routes (`POST`).

| Tool | Entity routes | Returns |
|---|---|---|
| `search_customers` | `/as-user/customer-search` | accounts by name, region, industry, country, owner or `ownedByMe` |
| `search_contacts` | `/as-user/contacts/search` | contacts by email, name or ID |
| `search_opportunities` | `/as-user/opportunities/search` | opportunities by account, name, ID or `ownedByMe` |
| `get_opportunity_stage_history` | `/as-user/opportunities/stage-history/search` | stage changes with dates |
| `get_account_overview` | customer, contact and opportunity search | one account with its contacts and opportunities |
| `get_opportunity_overview` | opportunity, line item, opportunity contact and activity search | one opportunity with line items, contact roles and latest activity (subjects only) |
| `get_recent_records` | `/as-user/recent` | records I recently viewed |
| `search_sales` | `/as-user/search` | name matches across accounts, contacts and opportunities |
| `search_reports` | `/as-user/reports/search` | reports I can see, by name (not run) |
| `check_salesforce_access` | `/as-user/access-check` | fields and objects my Salesforce access hides, per tool |
| `salesforce_whoami` | `/as-user/whoami` | which Salesforce user the calls run as |

Every tool validates its input, returns an allow-listed set of fields (text cut to 300 characters),
caps results at `MAX_RESULTS`, applies per-user rate and daily limits, and writes one audit log line.
Logs carry IDs only: no names, emails, tokens or returned records.

## Configuration

Environment variables; see [`.env.example`](.env.example). For local runs, copy it to `.env`.

| Variable | Required | Purpose |
|---|---|---|
| `ASGARDEO_BASE_URL`, `MCP_RESOURCE`, `MCP_SCOPE`, `ASGARDEO_CLIENT_ID` | yes | Asgardeo org, public MCP URL, scope, Claude connector app |
| `BACKEND_BASE_URL`, `BACKEND_TOKEN_URL`, `BACKEND_CLIENT_ID`, `BACKEND_CLIENT_SECRET` | yes | Choreo app for the entity service (client credentials) |
| `SF_TOKEN_URL`, `SF_CLIENT_ID`, `SF_CLIENT_SECRET` | yes | Salesforce token endpoint and External Client App |
| `ALLOWED_ORIGINS`, `REQUIRED_GROUPS`, `MAX_RESULTS`, `RATE_LIMIT_PER_MINUTE`, `DAILY_CALL_LIMIT`, `SF_TOKEN_TTL_SECONDS` | no | see `.env.example` |

The server refuses to start on an invalid or incomplete configuration. Keep the secrets as secrets.

## Run and test

```bash
npm install
npm test     # builds, then runs the end-to-end tests against fake Asgardeo, Salesforce and entity service
npm start    # runs dist/index.js with .env
```

## Deploy and connect

`Dockerfile` runs as UID 10014 on port 8080; `workload.yaml` declares the `mcp` endpoint. With
component name `sales-mcp` the public path is `/sales-mcp-mcp/mcp`, which must equal `MCP_RESOURCE`.

```bash
claude mcp add --transport http --client-id <ASGARDEO_CLIENT_ID> --callback-port 8075 \
  sales-mcp https://<gateway-host>/sales-mcp-mcp/mcp
```

## More

- [`docs/sobject-reads-parity.md`](docs/sobject-reads-parity.md): comparison with Salesforce's `sobject-reads` server
- [`docs/salesforce-api-context.md`](docs/salesforce-api-context.md): Salesforce's `api-context` server
- [`docs/code-changes.md`](docs/code-changes.md): changes in this server and the entity service
