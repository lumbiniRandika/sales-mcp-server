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
| `AUTH_DISABLED` | no | `true` = no auth, **local testing only** |
| `BACKEND_MODE` | no | `mock` (default, demo data) or `live` |
| `BACKEND_BASE_URL`, `BACKEND_TOKEN_URL`, `BACKEND_CLIENT_ID`, `BACKEND_CLIENT_SECRET` | when `live` | Choreo dev application (client credentials) |
| `BACKEND_SCOPES`, `BACKEND_TIMEOUT_MS` | no | |
| `PORT`, `MAX_RESULTS`, `RATE_LIMIT_PER_MINUTE` | no | defaults 8080, 50, 60 |

The server refuses to start on an invalid or incomplete configuration and logs why.

### Switching to the real backend

Set `BACKEND_MODE=live` and the four `BACKEND_*` values from the Choreo dev application
(store the secret as a secret in OpenChoreo). The server fetches a token with
`grant_type=client_credentials` (HTTP Basic client auth), caches it until 60 s before expiry,
and refreshes once and retries if the backend answers `401`.

## Run and test

```bash
npm install
npm test          # builds, then runs the end-to-end tests
npm start         # runs dist/index.js with .env
```

`npm test` starts a fake Asgardeo (real RS256 tokens and JWKS) and a fake Choreo backend
(client-credentials token endpoint and entity-service routes), then drives the server with the
official MCP client: metadata paths, every token rejection case, all four tools on demo data,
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
src/backend/mock.ts  demo data (fictitious)
src/rateLimit.ts     per-user limit (in memory, per replica)
src/log.ts           JSON log lines
test/                end-to-end tests
```
