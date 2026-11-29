// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

// End-to-end tests against the compiled server (run `npm test`, which builds first).
// A local fake Asgardeo serves the JWKS and signs real RS256 tokens; a local fake Choreo
// backend issues client-credentials tokens and serves the entity-service endpoints.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../dist/config.js";
import { createApp } from "../dist/server.js";
import { MockBackend } from "../dist/backend/mock.js";
import { LiveBackend } from "../dist/backend/live.js";

const CLIENT_ID = "claude-client-id";
const RESOURCE = "https://gateway.example.com/sales-mcp-mcp/mcp";
const MCP_PATH = "/sales-mcp-mcp/mcp";

const servers = [];
function listen(app) {
  return new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${s.address().port}`));
    servers.push(s);
  });
}

let base;          // fake Asgardeo org URL
let privateKey;
let kid;
let mockUrl;       // MCP server with demo data
let groupUrl;      // MCP server requiring a group
let liveUrl;       // MCP server with the live backend
const backendCalls = { token: 0, requests: [], failNextWith401: false };

async function sign(claims = {}, opts = {}) {
  let jwt = new SignJWT({ scope: "read_mcp", azp: CLIENT_ID, client_id: CLIENT_ID, username: "user@example.com", groups: ["sales"], ...claims })
    .setProtectedHeader({ alg: "RS256", kid, typ: "at+jwt" })
    .setIssuer(opts.issuer ?? `${base}/oauth2/token`)
    .setSubject("user-1")
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? "10m");
  if (opts.audience !== null) jwt = jwt.setAudience(opts.audience ?? CLIENT_ID);
  return jwt.sign(privateKey);
}

function env(extra = {}) {
  return {
    ASGARDEO_BASE_URL: base,
    MCP_RESOURCE: RESOURCE,
    MCP_SCOPE: "read_mcp",
    ASGARDEO_CLIENT_ID: CLIENT_ID,
    RATE_LIMIT_PER_MINUTE: "1000",
    ...extra,
  };
}

async function connect(url, token) {
  const client = new Client({ name: "test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url + MCP_PATH), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

function post(url, token, body = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) {
  return fetch(url + MCP_PATH, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

const parse = (result) => JSON.parse(result.content[0].text);

before(async () => {
  // Fake Asgardeo: only the JWKS is needed by the server.
  const keys = await generateKeyPair("RS256", { extractable: true });
  privateKey = keys.privateKey;
  const jwk = await exportJWK(keys.publicKey);
  kid = "test-key";
  const idp = express();
  idp.get("/t/demo/oauth2/jwks", (_req, res) => res.json({ keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }] }));
  base = `${await listen(idp)}/t/demo`;

  // Fake Choreo backend: client-credentials token endpoint + entity-service routes.
  const be = express();
  be.use(express.urlencoded({ extended: false }), express.json());
  be.post("/oauth2/token", (req, res) => {
    const expected = "Basic " + Buffer.from("be-client:be-secret").toString("base64");
    if (req.get("authorization") !== expected || req.body.grant_type !== "client_credentials") return res.status(401).json({ error: "invalid_client" });
    backendCalls.token += 1;
    res.json({ access_token: `be-token-${backendCalls.token}`, token_type: "Bearer", expires_in: 3600 });
  });
  be.post(["/customer-search", "/contacts/search", "/opportunities/search", "/opportunities/stage-history/search"], (req, res) => {
    if (backendCalls.failNextWith401) {
      backendCalls.failNextWith401 = false;
      return res.status(401).json({ message: "expired" });
    }
    if (!/^Bearer be-token-\d+$/.test(req.get("authorization") ?? "")) return res.status(401).json({ message: "no token" });
    backendCalls.requests.push({ path: req.path, body: req.body, auth: req.get("authorization"), correlationId: req.get("correlationId") });
    if (req.path === "/opportunities/search") {
      return res.json([{ id: "006000000000001AAA", name: "Live Opp", stageName: "Proposal", arr: 1, owner: { name: "O", email: "o@example.com", id: "005X", phone: "x" }, secretField: "must not leak" }]);
    }
    res.json([]);
  });
  const beUrl = await listen(be);

  mockUrl = await listen(createApp(loadConfig(env()), new MockBackend()));
  groupUrl = await listen(createApp(loadConfig(env({ REQUIRED_GROUPS: "app-sales-mcp-users-dev" })), new MockBackend()));
  const liveConfig = loadConfig(env({
    BACKEND_MODE: "live",
    BACKEND_BASE_URL: beUrl,
    BACKEND_TOKEN_URL: `${beUrl}/oauth2/token`,
    BACKEND_CLIENT_ID: "be-client",
    BACKEND_CLIENT_SECRET: "be-secret",
  }));
  liveUrl = await listen(createApp(liveConfig, new LiveBackend(liveConfig.backend)));
});

after(() => {
  for (const s of servers) s.close();
});

describe("configuration", () => {
  test("refuses to start with partial auth settings", () => {
    assert.throws(() => loadConfig({ ASGARDEO_BASE_URL: "https://api.asgardeo.io/t/x" }), /MCP_RESOURCE is required/);
  });
  test("rejects a base URL that includes /oauth2", () => {
    assert.throws(() => loadConfig(env({ ASGARDEO_BASE_URL: "https://api.asgardeo.io/t/x/oauth2/token" })), /without \/oauth2/);
  });
  test("requires backend credentials in live mode", () => {
    assert.throws(() => loadConfig(env({ BACKEND_MODE: "live" })), /BACKEND_BASE_URL is required/);
  });
  test("defaults to mock backend and port 8080", () => {
    const c = loadConfig(env());
    assert.equal(c.backend.mode, "mock");
    assert.equal(c.port, 8080);
    assert.equal(c.auth.issuer, `${base}/oauth2/token`);
  });
});

describe("OAuth metadata", () => {
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/sales-mcp-mcp/mcp",
    "/sales-mcp-mcp/.well-known/oauth-protected-resource",
  ]) {
    test(`served at ${path}`, async () => {
      const res = await fetch(mockUrl + path);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.resource, RESOURCE);
      assert.deepEqual(body.authorization_servers, [`${base}/oauth2/token`]);
      assert.deepEqual(body.scopes_supported, ["read_mcp"]);
    });
  }
  test("health check needs no token", async () => {
    const res = await fetch(mockUrl + "/healthz");
    assert.equal(res.status, 200);
    assert.equal((await res.json()).auth, "on");
  });
});

describe("token validation", () => {
  test("no token: 401 with resource_metadata challenge", async () => {
    const res = await post(mockUrl);
    assert.equal(res.status, 401);
    const header = res.headers.get("www-authenticate");
    assert.match(header, /^Bearer resource_metadata="https:\/\/gateway\.example\.com\/sales-mcp-mcp\/\.well-known\/oauth-protected-resource"/);
    assert.match(header, /scope="read_mcp"/);
  });
  test("aud = client ID and azp = client ID: accepted (what Asgardeo issues)", async () => {
    const res = await post(mockUrl, await sign());
    assert.equal(res.status, 200);
  });
  test("aud = MCP resource: accepted", async () => {
    const res = await post(mockUrl, await sign({ azp: "someone-else", client_id: "someone-else" }, { audience: RESOURCE }));
    assert.equal(res.status, 200);
  });
  test("aud = client ID but azp is another client: rejected", async () => {
    const res = await post(mockUrl, await sign({ azp: "other-client", client_id: "other-client" }));
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate"), /error="invalid_token"/);
  });
  test("unrelated audience: rejected", async () => {
    const res = await post(mockUrl, await sign({}, { audience: "https://other.example.com/api" }));
    assert.equal(res.status, 401);
  });
  test("wrong issuer: rejected", async () => {
    const res = await post(mockUrl, await sign({}, { issuer: "https://api.asgardeo.io/t/other/oauth2/token" }));
    assert.equal(res.status, 401);
  });
  test("expired token: rejected", async () => {
    const res = await post(mockUrl, await sign({}, { exp: Math.floor(Date.now() / 1000) - 120 }));
    assert.equal(res.status, 401);
  });
  test("tampered signature: rejected", async () => {
    const token = await sign();
    const [h, p] = token.split(".");
    const res = await post(mockUrl, `${h}.${p}.AAAA`);
    assert.equal(res.status, 401);
  });
  test("missing scope: 403 insufficient_scope", async () => {
    const res = await post(mockUrl, await sign({ scope: "openid profile" }));
    assert.equal(res.status, 403);
    assert.match(res.headers.get("www-authenticate"), /error="insufficient_scope"/);
  });
  test("required group missing: 403", async () => {
    const res = await post(groupUrl, await sign({ groups: ["engineering"] }));
    assert.equal(res.status, 403);
  });
  test("required group present: accepted", async () => {
    const res = await post(groupUrl, await sign({ groups: ["app-sales-mcp-users-dev"] }));
    assert.equal(res.status, 200);
  });
  test("GET on the MCP endpoint: 405", async () => {
    const res = await fetch(mockUrl + MCP_PATH, { headers: { Authorization: `Bearer ${await sign()}` } });
    assert.equal(res.status, 405);
  });
});

describe("MCP tools (demo data)", () => {
  let client;
  before(async () => {
    client = await connect(mockUrl, await sign());
  });
  after(async () => {
    await client.close();
  });

  test("lists the four read-only tools", async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(),
      ["get_opportunity_stage_history", "search_contacts", "search_customers", "search_opportunities"]);
    for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true);
  });
  test("search_customers by name", async () => {
    const out = parse(await client.callTool({ name: "search_customers", arguments: { name: "acme" } }));
    assert.equal(out.count, 1);
    assert.equal(out.items[0].name, "Acme Logistics");
  });
  test("search_opportunities open only, for an account", async () => {
    const out = parse(await client.callTool({ name: "search_opportunities", arguments: { customerIds: ["001DEMO00000001AAA"], status: "open" } }));
    assert.equal(out.count, 2);
  });
  test("search_contacts by email", async () => {
    const out = parse(await client.callTool({ name: "search_contacts", arguments: { email: "riley.chen@globex-bank.example" } }));
    assert.equal(out.items[0].title, "Head of Integration");
  });
  test("get_opportunity_stage_history", async () => {
    const out = parse(await client.callTool({ name: "get_opportunity_stage_history", arguments: { opportunityIds: ["006DEMO00000003AAA"] } }));
    assert.equal(out.items[0].stages.length, 4);
  });
  test("search_contacts with no criteria returns a tool error", async () => {
    const result = await client.callTool({ name: "search_contacts", arguments: {} });
    assert.equal(result.isError, true);
  });
  test("invalid Salesforce ID is rejected", async () => {
    let failed = false;
    try {
      const result = await client.callTool({ name: "search_opportunities", arguments: { ids: ["not-an-id; DROP"] } });
      failed = result.isError === true;
    } catch {
      failed = true;
    }
    assert.equal(failed, true);
  });
});

describe("MCP tools (live backend through client credentials)", () => {
  let client;
  before(async () => {
    client = await connect(liveUrl, await sign());
  });
  after(async () => {
    await client.close();
  });

  test("calls the entity service with the server's own token and a trimmed result", async () => {
    const out = parse(await client.callTool({ name: "search_opportunities", arguments: { customerIds: ["001000000000001AAA"], status: "open", limit: 5 } }));
    const call = backendCalls.requests.at(-1);
    assert.equal(call.path, "/opportunities/search");
    assert.deepEqual(call.body, { customerIds: ["001000000000001AAA"], isClosed: false, limit: 5, offset: 0 });
    assert.match(call.auth, /^Bearer be-token-\d+$/);
    assert.ok(call.correlationId);
    assert.equal(out.items[0].name, "Live Opp");
    assert.equal(out.items[0].secretField, undefined, "fields outside the allow-list are dropped");
    assert.deepEqual(out.items[0].owner, { name: "O", email: "o@example.com" });
  });
  test("reuses the cached backend token", async () => {
    const before = backendCalls.token;
    await client.callTool({ name: "search_customers", arguments: { name: "x" } });
    await client.callTool({ name: "search_contacts", arguments: { email: "a@example.com" } });
    assert.equal(backendCalls.token, before);
  });
  test("refreshes the backend token once on 401 and retries", async () => {
    const before = backendCalls.token;
    backendCalls.failNextWith401 = true;
    const result = await client.callTool({ name: "search_customers", arguments: { name: "y" } });
    assert.notEqual(result.isError, true);
    assert.equal(backendCalls.token, before + 1);
  });
  test("the user's Asgardeo token is never sent to the backend", () => {
    for (const r of backendCalls.requests) assert.match(r.auth, /^Bearer be-token-\d+$/);
  });
});
