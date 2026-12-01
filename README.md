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

All tools are read-only. Each one validates its arguments (Salesforce IDs, lengths, list sizes),
applies a per-user rate limit, returns only an allow-listed set of fields, caps results at
`MAX_RESULTS`, and writes one audit log line (`event: tool.call`: user, tool, arguments, row
count, outcome, correlation ID). The correlation ID is sent to the backend as the `correlationId`
header and shown to the user on errors.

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
- Tokens must be Asgardeo JWTs: signature from `<ASGARDEO_BASE_URL>/oauth2/jwks`, issuer
  `<ASGARDEO_BASE_URL>/oauth2/token`, not expired (30 s clock tolerance), and carrying `MCP_SCOPE`.
- Audience: `aud` = `MCP_RESOURCE`, **or** `aud` and `azp` = `ASGARDEO_CLIENT_ID`. Asgardeo issues
  MCP tokens with `aud` = the client ID, not the MCP server identifier.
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
| `ASGARDEO_CLIENT_ID` | yes for Asgardeo | Claude app client ID |
| `REQUIRED_GROUPS`, `GROUPS_CLAIM` | no | group restriction |
| `PROTECTED_RESOURCE_METADATA_URL` | no | override the URL advertised in `WWW-Authenticate` |
| `BACKEND_BASE_URL`, `BACKEND_TOKEN_URL`, `BACKEND_CLIENT_ID`, `BACKEND_CLIENT_SECRET` | yes | Choreo dev application (client credentials) |
| `BACKEND_SCOPES`, `BACKEND_TIMEOUT_MS` | no | |
| `PORT`, `MAX_RESULTS`, `RATE_LIMIT_PER_MINUTE` | no | defaults 8080, 50, 60 |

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
