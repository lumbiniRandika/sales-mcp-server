# Sales MCP Server

Remote MCP server (Streamable HTTP) that gives Claude **read-only** sales data. Users sign in
with **Asgardeo**; the server reads data from the **sales entity service** on Choreo using its
own application credentials (OAuth 2.0 client credentials). The user's token is never sent to
the backend.

```
Claude ──(Asgardeo user token)──► Sales MCP server ──(client-credentials token)──► Choreo: sales entity service ──► Salesforce
```

## Tools

| Tool | Backend call | Returns |
|---|---|---|
| `search_customers` | `POST /customer-search` | account basics, owner, ARR, open opportunity count |
| `search_contacts` | `POST /contacts/search` | name, title, email, account, owner |
| `search_opportunities` | `POST /opportunities/search` | stage, close date, ARR, type, business unit, confidence, owner |
| `get_opportunity_stage_history` | `POST /opportunities/stage-history/search` | stage changes with dates |
| `get_account_overview` | `POST /customer-search`, `/contacts/search` and `/opportunities/search`, in parallel | one account with its contacts and (by default open) opportunities |
| `get_opportunity_overview` | `POST /opportunities/search`, `/opportunity-line-items/search`, `/opportunity-contacts/search` and `/opportunities/activities/search`, in parallel | one opportunity with its line items (no commission), contact roles and latest activity (subjects only; `activityLimit: 0` skips it) |
| `get_recent_records` (user mode only) | `POST /as-user/recent` | IDs and names of accounts, contacts or opportunities I recently viewed |
| `search_sales` (user mode only) | `POST /as-user/search` | name matches across accounts, contacts and opportunities, grouped by kind |
| `search_reports` (user mode only) | `POST /as-user/reports/search` | Salesforce reports I can see, by name |

All tools are read-only. Each one validates its arguments (Salesforce IDs, lengths, list sizes;
search terms need at least 2 characters and may not contain `%`, `_` or `*`), applies a per-user
rate limit (`RATE_LIMIT_PER_MINUTE`, default 20) and daily cap (`DAILY_CALL_LIMIT`, default 100; both
counted per replica), returns only an allow-listed set of fields with text values cut to 300
characters, caps results at `MAX_RESULTS`, and writes one audit log line (`event: tool.call`: user,
tool, arguments, row count, outcome, correlation ID). Tools ask the backend for one record more
than the page size, so `truncated` is true exactly when more results exist. The correlation ID is
sent to the backend as the `correlationId` header and shown to the user on errors.

### Request IDs

Every HTTP request gets one ID: the gateway's `X-Request-Id` when it is present and well-formed
(8-128 characters of `A-Z a-z 0-9 . _ : -`), otherwise a new UUID. The server returns it in the
`X-Request-Id` response header and adds it as `requestId` to every log line written for that request:
the `http.request` access line (method, path, status, duration, `user`, `tokenId`; health checks are not
logged), auth rejections, `backend.request` and the `tool.call` audit line. The same value is the
tool's correlation ID, so one ID links the gateway log, the server logs, the sales entity service
log and the reference a user reports. To trace a request:

```bash
kubectl logs deploy/<sales-mcp deployment> | grep '"requestId":"<id>"'
```

### No personal data in logs

User and token identity come from the validated token, never from request headers:

| Field | Value | Use |
|---|---|---|
| `user` | Asgardeo user ID (`sub`, a UUID). If the app's subject attribute is email or username, `h:` + 16 hex chars of its SHA-256 instead | Look the user up in the Asgardeo console (Users → user ID); same value across tokens |
| `tokenId` | the token's `jti`, or `h:` + a hash of the token | Groups all calls made with one access token |
| `client` | `azp` / `client_id` | Which Asgardeo app the token was issued to |

Names, email addresses and usernames are not logged. Tool arguments that can hold personal data
(`name`, `email`, `ownerEmails`, `nameContains`) are logged as `[redacted]`; Salesforce IDs, regions,
industries, countries, status and paging values are kept. Returned records are never logged.

## Authentication

Same model as [mock-mcp-server](https://github.com/SaviNimz/mock-mcp-server), with the fixes found
while testing it:

- `POST /mcp` without a token → `401` with
  `WWW-Authenticate: Bearer resource_metadata="…", scope="…"`.
- Protected-resource metadata (RFC 9728) is served at the standard path
  `/.well-known/oauth-protected-resource/<resource path>`, at `/.well-known/oauth-protected-resource`,
  and under the resource's own prefix, so it is found whether or not the gateway strips the path.
- Tokens must be Asgardeo JWT access tokens: signature from `<ASGARDEO_BASE_URL>/oauth2/jwks` with
  `alg` RS256 only, header `typ` = `at+jwt` (RFC 9068), issuer `<ASGARDEO_BASE_URL>/oauth2/token`,
  `exp` and `sub` present, not expired (30 s clock tolerance), and carrying `MCP_SCOPE`.
- Audience and client: `aud` must contain `MCP_RESOURCE` **and** `azp` (or `client_id`) must equal
  `ASGARDEO_CLIENT_ID`. Asgardeo issues MCP tokens with `aud` = [client ID, MCP URL] and `azp` = the
  client ID, so a token from any other Asgardeo app, or bound to another resource, is rejected.
- If the JWKS endpoint is unreachable the server answers 503 and accepts no token (fail closed);
  an unknown `kid` triggers one JWKS refetch, then 401.
- `Origin`: requests without one (server-to-server) are allowed; a present `Origin` must be the
  resource's own origin or in `ALLOWED_ORIGINS`, otherwise 403 (MCP Streamable HTTP, 2025-11-25).
- Every response carries `X-Content-Type-Options: nosniff`, a restrictive `Content-Security-Policy`
  (with `upgrade-insecure-requests`), `Strict-Transport-Security: max-age=31536000; includeSubDomains`
  and `Cache-Control: no-store`.
- Optional `REQUIRED_GROUPS`: the user must be in at least one of these groups (`groups` claim).
- Rejected tokens are logged with the failing claim (`event: auth.token_rejected`), never the token.

### Asgardeo setup

1. **Resources → MCP Servers → New**: identifier = `MCP_RESOURCE` exactly; add the scope (`read_mcp`).
2. **Applications → MCP Client Application** for Claude: redirect URLs
   `https://claude.ai/api/mcp/auth_callback` (claude.ai / Desktop) and `http://localhost:8075/callback`
   (Claude Code with `--callback-port 8075`); public client, PKCE.
3. In that app: **Authorization → Authorize resource** → the MCP server, scope `read_mcp`.
4. RBAC: create an application role with `read_mcp` and assign it to the users or groups who may use it.

## Configuration

All settings are environment variables; see [`.env.example`](.env.example). For local runs, copy it
to `.env`. A local `.env` **overrides** variables already exported in your shell (logged as
`config.env_file` with the overridden names), so unrelated `ASGARDEO_*` exports can't point the
server at another organization.

| Variable | Required | Notes |
|---|---|---|
| `ASGARDEO_BASE_URL` | yes | `https://api.asgardeo.io/t/<org>`, without `/oauth2/...` |
| `MCP_RESOURCE` | yes | public MCP URL = Asgardeo MCP server identifier (no `:443`, no trailing `/`) |
| `MCP_SCOPE` | yes | space-separated scopes, e.g. `read_mcp` |
| `ASGARDEO_CLIENT_ID` | yes | Claude connector app client ID; every token's `azp` must equal it |
| `ALLOWED_ORIGINS` | no | comma-separated browser origins allowed to call the MCP endpoint |
| `REQUIRED_GROUPS`, `GROUPS_CLAIM` | no | group restriction |
| `PROTECTED_RESOURCE_METADATA_URL` | no | override the URL advertised in `WWW-Authenticate` |
| `BACKEND_BASE_URL`, `BACKEND_TOKEN_URL`, `BACKEND_CLIENT_ID`, `BACKEND_CLIENT_SECRET` | yes | Choreo dev application (client credentials) |
| `BACKEND_SCOPES`, `BACKEND_TIMEOUT_MS` | no | |
| `PORT`, `MAX_RESULTS`, `RATE_LIMIT_PER_MINUTE`, `DAILY_CALL_LIMIT` | no | defaults 8080, 100, 20, 100 |

The server refuses to start on an invalid or incomplete configuration and logs why.

### Backend

There is no mock or demo mode (`BACKEND_MODE` from older builds is ignored and logged as
`config.ignored`). The tools always call the sales entity service. Set the four `BACKEND_*` values from the Choreo
dev application (store the secret as a secret in OpenChoreo). The server fetches a token with
`grant_type=client_credentials` (HTTP Basic client auth), caches it until 60 s before expiry,
and refreshes once and retries if the backend answers `401`.

Backend logging (bodies, tokens and the client secret are never logged):

| Event | When | Fields |
|---|---|---|
| `server.started` | startup | `backend.baseUrl`, `tokenUrl`, `clientId`, `scopes`, `timeoutMs` |
| `backend.token` | a new service token was issued | `tokenUrl`, `status`, `expiresIn`, `ms` |
| `backend.token_rejected` / `backend.token_request_failed` | token endpoint refused or unreachable (wrong client ID/secret, scope, URL) | `tokenUrl`, `status` or `timedOut`, `ms` |
| `backend.request` | every entity-service call | `method`, `path`, `status`, `ms`, `retried`, `outcome` (`ok`, `error`, `retrying_with_new_token`, `unexpected_response`), `records`, `correlationId` |
| `backend.request_failed` | backend unreachable or timed out | `path`, `timedOut`, `message` |

### Salesforce access as the signed-in user (`SF_AUTH_MODE=user`)

By default (`integration`) the entity service reads Salesforce as its integration user. In `user`
mode each tool call runs as the signed-in user's own Salesforce user:

```
Claude ──(Asgardeo token A)──► MCP server ──(token exchange: A + External Client App credentials)──► Salesforce token endpoint
                                   │                                     Apex handler validates A, finds the existing active user
                                   │◄──────────────── Salesforce token B (runs as that user) ─────────┘
                                   └──(Choreo app token + X-Salesforce-Token: B)──► entity service /as-user/* ──(B)──► Salesforce
```

- The server sends the validated Asgardeo token as `subject_token`
  (`grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, `subject_token_type` from
  `SF_SUBJECT_TOKEN_TYPE`), with the External Client App's consumer key and secret.
- Token B is cached in memory per user for `SF_TOKEN_TTL_SECONDS` (default 600, at most 1800). If the
  entity service answers `401` with `code: SALESFORCE_TOKEN_REJECTED`, the server drops B and
  exchanges once more.
- No fallback: if the exchange fails (no unique active Salesforce user, app not assigned to the user,
  wrong credentials), the tool returns "Your Salesforce access could not be verified" and no backend
  call is made. The integration-user routes are never called in this mode.
- Tokens A and B and the consumer secret are never logged. `salesforce.exchange` logs the user
  reference and the Salesforce user ID; `salesforce.exchange_rejected` logs Salesforce's `error` code.
- The `check_salesforce_access` tool (user mode only) lists, per tool, the fields and objects the
  user's Salesforce access hides (field-level security or object permissions). It costs about 15
  Salesforce describe calls. In user mode the server instructions tell Claude to call it once at the
  start of each conversation, keep the result in the conversation, and not call tools it reports as
  blocked. When a tool hits a hidden field anyway, its error names the field and points to this tool.
- The `salesforce_whoami` tool (user mode only) shows which Salesforce user the calls run as (with
  email, role, profile, manager and time zone), for testing the setup.
- "My records": `search_opportunities` and `search_customers` take `ownedByMe` (user mode only). The
  Salesforce user ID comes from the token exchange response, so it costs no extra call; it is sent as
  `ownerIds`.
- `ownerEmails` on `search_customers` is sent as `customerOwnersAnyRole` when the read goes to
  Salesforce (always in user mode, or with `realTime` in integration mode), because the entity
  service applies `customerOwners` only on the synced-database path. On Salesforce it matches the
  account owner, renewal manager or field sales owner.
- `get_account_overview` makes three backend requests and `get_opportunity_overview` four, but each
  counts once against the per-minute and daily limits.
- `get_recent_records` and `search_sales` exist only in user mode: a recent list or a search as the
  integration user would show other people's data. The entity service builds the SOQL/SOSL from
  validated input (an allow-listed object; an escaped search term) and selects standard fields only.
  The search term is redacted in the audit log, like other free-text arguments.
- `search_reports` exists only in user mode, so only reports in folders shared with the user come
  back. It lists reports; it doesn't run them (neither can Salesforce's `sobject-reads` server).
- See [`docs/sobject-reads-parity.md`](docs/sobject-reads-parity.md) for how these tools compare with
  Salesforce's hosted `sobject-reads` MCP server.

Settings: `SF_AUTH_MODE`, `SF_TOKEN_URL`, `SF_CLIENT_ID`, `SF_CLIENT_SECRET`, `SF_SUBJECT_TOKEN_TYPE`,
`SF_SCOPE`, `SF_TOKEN_TTL_SECONDS`, `SF_TIMEOUT_MS` (see [`.env.example`](.env.example)).
`ASGARDEO_CLIENT_ID` is required in this mode.

## Run and test

```bash
npm install
npm test          # builds, then runs the end-to-end tests
npm start         # runs dist/index.js with .env
```

`npm test` starts a fake Asgardeo (real RS256 tokens and JWKS) and a fake Choreo backend
(client-credentials token endpoint and entity-service routes), then drives the server with the
official MCP client: metadata paths, every token rejection case, all four tools against the fake backend,
and the live backend path (token caching, 401 retry, field trimming, no user-token forwarding).

## Deploy on OpenChoreo

`Dockerfile` builds and runs as UID 10014 on port 8080. `workload.yaml` declares the `mcp`
endpoint; with component name `sales-mcp` the public path is `/sales-mcp-mcp/mcp`, matching
`MCP_RESOURCE`. Set the environment variables on the component (Deploy → Workload →
Environment Variables) and the secret as a secret.

For clients that discover metadata only at the standard location (Claude Code after "Clear
authentication"), the gateway must route
`https://<host>/.well-known/oauth-protected-resource/sales-mcp-mcp/mcp` to this component. The
server already answers on that path.

## Connect Claude Code

```bash
claude mcp add --transport http --client-id <ASGARDEO_CLIENT_ID> --callback-port 8075 \
  sales-mcp https://<gateway-host>/sales-mcp-mcp/mcp
```

Then run `/mcp`, choose sales-mcp, and authenticate.

## Layout

```
src/config.ts        environment parsing and validation
src/auth.ts          metadata router and token validation middleware
src/server.ts        Express app and the MCP endpoint (stateless Streamable HTTP)
src/tools.ts         tool definitions, argument validation, field allow-lists, audit
src/backend/live.ts  Choreo client (client credentials, token cache, retry, timeouts)
src/rateLimit.ts     per-user limit (in memory, per replica)
src/requestContext.ts request ID middleware and access log
src/log.ts           JSON log lines (adds requestId automatically)
test/                end-to-end tests
```
