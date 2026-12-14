// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

// End-to-end tests against the compiled server (run `npm test`, which builds first).
// A local fake Asgardeo serves the JWKS and signs real RS256 tokens; a local fake Choreo
// backend issues client-credentials tokens, exchanges Salesforce tokens and serves the entity
// service's /as-user endpoints.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../dist/config.js";
import { createApp } from "../dist/server.js";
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
let beUrl;         // fake Choreo backend
let appUrl;        // MCP server
let groupUrl;      // MCP server requiring a group
const backendCalls = { token: 0, requests: [], failNextWith401: false };

async function sign(claims = {}, opts = {}) {
  let jwt = new SignJWT({ scope: "read_mcp", azp: CLIENT_ID, client_id: CLIENT_ID, username: "user@example.com", groups: ["sales"], ...claims })
    .setProtectedHeader({ alg: "RS256", kid, typ: opts.typ ?? "at+jwt" })
    .setIssuer(opts.issuer ?? `${base}/oauth2/token`)
    .setSubject(opts.sub ?? "user-1")
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? "10m");
  // What Asgardeo issues for an MCP-server resource: aud = [client ID, MCP URL], azp = client ID.
  if (opts.audience !== null) jwt = jwt.setAudience(opts.audience ?? [CLIENT_ID, RESOURCE]);
  return jwt.sign(privateKey);
}

function env(extra = {}) {
  return {
    ASGARDEO_BASE_URL: base,
    MCP_RESOURCE: RESOURCE,
    MCP_SCOPE: "read_mcp",
    ASGARDEO_CLIENT_ID: CLIENT_ID,
    RATE_LIMIT_PER_MINUTE: "1000",
    DAILY_CALL_LIMIT: "100000",
    BACKEND_BASE_URL: beUrl,
    BACKEND_TOKEN_URL: `${beUrl}/oauth2/token`,
    BACKEND_CLIENT_ID: "be-client",
    BACKEND_CLIENT_SECRET: "be-secret",
    SF_TOKEN_URL: `${beUrl}/services/oauth2/token`,
    SF_CLIENT_ID: "sf-client",
    SF_CLIENT_SECRET: "sf-secret",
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

// Records the fake entity service returns, per route. Extra fields check the allow-lists.
const BACKEND_DATA = {
  "/as-user/customer-search": [{ id: "001000000000001AAA", name: "Acme Logistics", industry: "Transportation", internalNote: "must not leak" }],
  "/as-user/contacts/search": [{ id: "003000000000001AAA", name: "Riley Chen", email: "riley.chen@globex-bank.example", title: "Head of Integration", phone: "must not leak" }],
  "/as-user/opportunities/search": [{ id: "006000000000001AAA", name: "Live Opp", stageName: "Proposal", arr: 1, owner: { name: "O", email: "o@example.com", id: "005X", phone: "x" }, secretField: "must not leak" }],
  "/as-user/opportunities/stage-history/search": [{ opportunityId: "006000000000003AAA", stages: [{}, {}, {}, {}] }],
  "/as-user/opportunity-line-items/search": [{ id: "00k000000000001AAA", name: "APIM Subscription", quantity: 1, totalPrice: 50000, commission: 7,
    product: { id: "01t0", name: "API Manager", productCode: "APIM", family: "Subscription", engProductCode: "must not leak" } }],
  "/as-user/opportunity-contacts/search": [{ contactId: "003000000000001AAA", name: "Riley Chen", role: "Decision Maker", isPrimary: true, phone: "must not leak" }],
  "/as-user/opportunities/activities/search": [{ opportunityId: "006000000000001AAA", activities: Array.from({ length: 4 }, (_, i) =>
    ({ id: `00T${i}`, type: "TASK", subject: `Call ${i}`, occurredAt: "2026-12-01T00:00:00Z", text: "must not leak" })) }],
};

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
  // Salesforce token exchange: every user gets a Salesforce token.
  be.post("/services/oauth2/token", (_req, res) => res.json({
    access_token: "sf-user-token", id: "https://login.salesforce.com/id/00D000000000001/005000000000001AAA",
  }));
  be.post(Object.keys(BACKEND_DATA), (req, res) => {
    if (backendCalls.failNextWith401) {
      backendCalls.failNextWith401 = false;
      return res.status(401).json({ message: "expired" });
    }
    if (!/^Bearer be-token-\d+$/.test(req.get("authorization") ?? "")) return res.status(401).json({ message: "no token" });
    backendCalls.requests.push({ path: req.path, body: req.body, auth: req.get("authorization"), correlationId: req.get("correlationId"),
      sfToken: req.get("x-salesforce-token") });
    res.json(BACKEND_DATA[req.path]);
  });
  beUrl = await listen(be);

  const appConfig = loadConfig(env());
  appUrl = await listen(createApp(appConfig, new LiveBackend(appConfig.backend)));
  const groupConfig = loadConfig(env({ REQUIRED_GROUPS: "app-sales-mcp-users-dev" }));
  groupUrl = await listen(createApp(groupConfig, new LiveBackend(groupConfig.backend)));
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
  test("requires the backend settings", () => {
    assert.throws(() => loadConfig(env({ BACKEND_BASE_URL: "" })), /BACKEND_BASE_URL is required/);
    assert.throws(() => loadConfig(env({ BACKEND_CLIENT_SECRET: "" })), /BACKEND_CLIENT_SECRET is required/);
  });
  test("requires the Asgardeo settings: authentication cannot be turned off", () => {
    assert.throws(() => loadConfig(env({ ASGARDEO_BASE_URL: "", AUTH_DISABLED: "true" })), /ASGARDEO_BASE_URL is required/);
  });
  test("defaults to port 8080", () => {
    const c = loadConfig(env());
    assert.equal(c.backend.baseUrl, beUrl);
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
      const res = await fetch(appUrl + path);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.resource, RESOURCE);
      assert.deepEqual(body.authorization_servers, [`${base}/oauth2/token`]);
      assert.deepEqual(body.scopes_supported, ["read_mcp"]);
    });
  }
  test("health check needs no token", async () => {
    const res = await fetch(appUrl + "/healthz");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok" });
  });
});

describe("token validation", () => {
  test("no token: 401 with resource_metadata challenge", async () => {
    const res = await post(appUrl);
    assert.equal(res.status, 401);
    const header = res.headers.get("www-authenticate");
    assert.match(header, /^Bearer resource_metadata="https:\/\/gateway\.example\.com\/sales-mcp-mcp\/\.well-known\/oauth-protected-resource"/);
    assert.match(header, /scope="read_mcp"/);
  });
  test("aud = [client ID, MCP URL] and azp = client ID: accepted (what Asgardeo issues)", async () => {
    const res = await post(appUrl, await sign());
    assert.equal(res.status, 200);
  });
  test("aud = client ID only (not bound to this resource): rejected", async () => {
    const res = await post(appUrl, await sign({}, { audience: CLIENT_ID }));
    assert.equal(res.status, 401);
  });
  test("aud = MCP URL but issued to another client (azp): rejected", async () => {
    const res = await post(appUrl, await sign({ azp: "other-client", client_id: "other-client" }, { audience: RESOURCE }));
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate"), /error="invalid_token"/);
  });
  test("no azp or client_id: rejected", async () => {
    const res = await post(appUrl, await sign({ azp: undefined, client_id: undefined }));
    assert.equal(res.status, 401);
  });
  test("typ other than at+jwt (e.g. an ID token, typ JWT): rejected", async () => {
    const res = await post(appUrl, await sign({}, { typ: "JWT" }));
    assert.equal(res.status, 401);
  });
  test("typ application/at+jwt: accepted (RFC 9068 equivalent)", async () => {
    const res = await post(appUrl, await sign({}, { typ: "application/at+jwt" }));
    assert.equal(res.status, 200);
  });
  test("HMAC-signed token (alg HS256): rejected by the algorithm allow-list", async () => {
    const token = await new SignJWT({ scope: "read_mcp", azp: CLIENT_ID })
      .setProtectedHeader({ alg: "HS256", kid, typ: "at+jwt" })
      .setIssuer(`${base}/oauth2/token`).setSubject("user-1").setAudience([CLIENT_ID, RESOURCE])
      .setIssuedAt().setExpirationTime("10m")
      .sign(new TextEncoder().encode("a-shared-secret-that-is-long-enough-for-hs256"));
    const res = await post(appUrl, token);
    assert.equal(res.status, 401);
  });
  test("unrelated audience: rejected", async () => {
    const res = await post(appUrl, await sign({}, { audience: "https://other.example.com/api" }));
    assert.equal(res.status, 401);
  });
  test("wrong issuer: rejected", async () => {
    const res = await post(appUrl, await sign({}, { issuer: "https://api.asgardeo.io/t/other/oauth2/token" }));
    assert.equal(res.status, 401);
  });
  test("expired token: rejected", async () => {
    const res = await post(appUrl, await sign({}, { exp: Math.floor(Date.now() / 1000) - 120 }));
    assert.equal(res.status, 401);
  });
  test("tampered signature: rejected", async () => {
    const token = await sign();
    const [h, p] = token.split(".");
    const res = await post(appUrl, `${h}.${p}.AAAA`);
    assert.equal(res.status, 401);
  });
  test("missing scope: 403 insufficient_scope", async () => {
    const res = await post(appUrl, await sign({ scope: "openid profile" }));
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
    const res = await fetch(appUrl + MCP_PATH, { headers: { Authorization: `Bearer ${await sign()}` } });
    assert.equal(res.status, 405);
  });
});

describe("MCP tools", () => {
  let client;
  before(async () => {
    client = await connect(appUrl, await sign());
  });
  after(async () => {
    await client.close();
  });

  test("lists the read-only tools", async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(),
      ["check_salesforce_access", "get_account_overview", "get_opportunity_overview", "get_opportunity_stage_history",
        "get_recent_records", "salesforce_whoami", "search_contacts", "search_customers", "search_opportunities",
        "search_reports", "search_sales"]);
    for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true);
    assert.match(client.getInstructions(), /check_salesforce_access/);
  });
  test("search_customers by name", async () => {
    const out = parse(await client.callTool({ name: "search_customers", arguments: { name: "acme" } }));
    const call = backendCalls.requests.at(-1);
    assert.equal(call.path, "/as-user/customer-search");
    assert.equal(call.body.customerNameLike, "acme");
    assert.equal(out.count, 1);
    assert.equal(out.items[0].name, "Acme Logistics");
    assert.equal(out.items[0].internalNote, undefined);
  });
  test("get_account_overview: account, contacts and opportunities in one tool call", async () => {
    const before = backendCalls.requests.length;
    const out = parse(await client.callTool({ name: "get_account_overview", arguments: { accountId: "001000000000001AAA", limit: 5 } }));
    const calls = backendCalls.requests.slice(before);
    assert.deepEqual(calls.map((c) => c.path).sort(), ["/as-user/contacts/search", "/as-user/customer-search", "/as-user/opportunities/search"]);
    const byPath = Object.fromEntries(calls.map((c) => [c.path, c.body]));
    assert.deepEqual(byPath["/as-user/customer-search"].ids, ["001000000000001AAA"]);
    assert.equal(byPath["/as-user/customer-search"].isRealTime, true, "always Salesforce, never the synced copy");
    assert.equal(byPath["/as-user/contacts/search"].accountId, "001000000000001AAA");
    assert.equal(byPath["/as-user/contacts/search"].limit, 6);
    assert.deepEqual(byPath["/as-user/opportunities/search"].customerIds, ["001000000000001AAA"]);
    assert.equal(byPath["/as-user/opportunities/search"].isClosed, false, "open opportunities by default");
    assert.equal(out.account.name, "Acme Logistics");
    assert.equal(out.account.internalNote, undefined);
    assert.equal(out.opportunities.status, "open");
    assert.ok(Array.isArray(out.contacts.items));
  });
  test("get_opportunity_overview: opportunity, line items, contacts and latest activity in one tool call", async () => {
    const before = backendCalls.requests.length;
    const out = parse(await client.callTool({ name: "get_opportunity_overview",
      arguments: { opportunityId: "006000000000001AAA", limit: 5, activityLimit: 2 } }));
    const calls = backendCalls.requests.slice(before);
    assert.deepEqual(calls.map((c) => c.path).sort(),
      ["/as-user/opportunities/activities/search", "/as-user/opportunities/search", "/as-user/opportunity-contacts/search", "/as-user/opportunity-line-items/search"]);
    const byPath = Object.fromEntries(calls.map((c) => [c.path, c.body]));
    assert.deepEqual(byPath["/as-user/opportunities/search"].ids, ["006000000000001AAA"]);
    assert.equal(byPath["/as-user/opportunity-line-items/search"].opportunityId, "006000000000001AAA");
    assert.equal(byPath["/as-user/opportunity-line-items/search"].limit, 6);
    assert.equal(byPath["/as-user/opportunity-contacts/search"].opportunityId, "006000000000001AAA");
    assert.deepEqual(byPath["/as-user/opportunities/activities/search"].opportunityIds, ["006000000000001AAA"]);

    assert.equal(out.opportunity.name, "Live Opp");
    assert.equal(out.lineItems.items[0].commission, undefined, "commission is not returned");
    assert.deepEqual(out.lineItems.items[0].product, { name: "API Manager", productCode: "APIM", family: "Subscription" });
    assert.equal(out.contacts.items[0].role, "Decision Maker");
    assert.equal(out.contacts.items[0].phone, undefined);
    assert.equal(out.activities.count, 2);
    assert.equal(out.activities.truncated, true);
    assert.deepEqual(out.activities.items.map((a) => a.subject), ["Call 0", "Call 1"]);
    assert.equal(out.activities.items[0].text, undefined);
  });
  test("get_opportunity_overview with activityLimit 0 skips the activity read", async () => {
    const before = backendCalls.requests.length;
    const out = parse(await client.callTool({ name: "get_opportunity_overview",
      arguments: { opportunityId: "006000000000001AAA", activityLimit: 0 } }));
    const paths = backendCalls.requests.slice(before).map((c) => c.path);
    assert.equal(paths.includes("/as-user/opportunities/activities/search"), false);
    assert.equal(out.activities, undefined);
  });
  test("get_account_overview rejects an ID that isn't a Salesforce ID", async () => {
    let rejected = false;
    try {
      rejected = (await client.callTool({ name: "get_account_overview", arguments: { accountId: "acme" } })).isError === true;
    } catch {
      rejected = true;
    }
    assert.equal(rejected, true);
  });
  test("search_contacts by email", async () => {
    const out = parse(await client.callTool({ name: "search_contacts", arguments: { email: "riley.chen@globex-bank.example" } }));
    assert.equal(backendCalls.requests.at(-1).body.email, "riley.chen@globex-bank.example");
    assert.equal(out.items[0].title, "Head of Integration");
    assert.equal(out.items[0].phone, undefined);
  });
  test("get_opportunity_stage_history", async () => {
    const out = parse(await client.callTool({ name: "get_opportunity_stage_history", arguments: { opportunityIds: ["006000000000003AAA"] } }));
    assert.deepEqual(backendCalls.requests.at(-1).body, { opportunityIds: ["006000000000003AAA"] });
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

describe("Backend calls through client credentials", () => {
  let client;
  before(async () => {
    client = await connect(appUrl, await sign());
  });
  after(async () => {
    await client.close();
  });

  test("calls the entity service with the server's own token and a trimmed result", async () => {
    const out = parse(await client.callTool({ name: "search_opportunities", arguments: { customerIds: ["001000000000001AAA"], status: "open", limit: 5 } }));
    const call = backendCalls.requests.at(-1);
    assert.equal(call.path, "/as-user/opportunities/search");
    // One more than the page size, so "truncated" can tell whether more results exist.
    assert.deepEqual(call.body, { customerIds: ["001000000000001AAA"], isClosed: false, limit: 6, offset: 0 });
    assert.match(call.auth, /^Bearer be-token-\d+$/);
    assert.ok(call.correlationId);
    assert.equal(out.items[0].name, "Live Opp");
    assert.equal(out.items[0].secretField, undefined, "fields outside the allow-list are dropped");
    assert.deepEqual(out.items[0].owner, { name: "O", email: "o@example.com" });
  });
  test("reuses the cached backend token", async () => {
    const before = backendCalls.token;
    await client.callTool({ name: "search_customers", arguments: { name: "xx" } });
    await client.callTool({ name: "search_contacts", arguments: { email: "a@example.com" } });
    assert.equal(backendCalls.token, before);
  });
  test("refreshes the backend token once on 401 and retries", async () => {
    const before = backendCalls.token;
    backendCalls.failNextWith401 = true;
    const result = await client.callTool({ name: "search_customers", arguments: { name: "yy" } });
    assert.notEqual(result.isError, true);
    assert.equal(backendCalls.token, before + 1);
  });
  test("the user's Asgardeo token is never sent to the backend; their Salesforce token always is", () => {
    for (const r of backendCalls.requests) {
      assert.match(r.auth, /^Bearer be-token-\d+$/);
      assert.equal(r.sfToken, "sf-user-token");
    }
  });
  test("each backend call is logged with path, status, timing and record count, without bodies", async () => {
    const lines = await captureBackendLogs(() =>
      client.callTool({ name: "search_opportunities", arguments: { customerIds: ["001000000000001AAA"] } }),
    );
    const call = lines.find((l) => l.event === "backend.request");
    assert.equal(call?.method, "POST");
    assert.equal(call?.path, "/as-user/opportunities/search");
    assert.equal(call?.status, 200);
    assert.equal(call?.outcome, "ok");
    assert.equal(call?.records, 1);
    assert.equal(call?.retried, false);
    assert.equal(typeof call?.ms, "number");
    assert.ok(call?.correlationId);
    const all = JSON.stringify(lines);
    for (const leak of ["Live Opp", "o@example.com", "be-secret", "be-token-", "Basic "]) assert.ok(!all.includes(leak), leak);
  });
  test("a token refresh and 401 retry are logged, without the token or secret", async () => {
    backendCalls.failNextWith401 = true;
    const lines = await captureBackendLogs(() => client.callTool({ name: "search_customers", arguments: { name: "zz" } }));
    const events = lines.filter((l) => l.event.startsWith("backend.")).map((l) => `${l.event}:${l.outcome ?? l.status}`);
    assert.deepEqual(events, ["backend.request:retrying_with_new_token", "backend.token:200", "backend.request:ok"]);
    const token = lines.find((l) => l.event === "backend.token");
    assert.ok(token.tokenUrl && token.expiresIn > 0);
    assert.equal(lines.find((l) => l.event === "backend.request" && l.outcome === "ok").retried, true);
    const all = JSON.stringify(lines);
    for (const leak of ["be-secret", "be-token-", "Basic "]) assert.ok(!all.includes(leak), leak);
  });
});

describe("Backend network failures", () => {
  test("an unreachable backend is logged with the underlying cause", async () => {
    const config = loadConfig(env({ BACKEND_BASE_URL: "http://127.0.0.1:1/sales" }));
    const backend = new LiveBackend(config.backend, async (url, init) => {
      if (String(url) === config.backend.tokenUrl) return fetch(url, init);
      const err = new TypeError("fetch failed");
      err.cause = Object.assign(new Error("getaddrinfo ENOTFOUND sales.example"), { code: "ENOTFOUND", hostname: "sales.example" });
      throw err;
    });
    let thrown;
    const lines = await captureBackendLogs(async () => {
      thrown = await backend.searchCustomers({ name: "x", limit: 1, offset: 0 }, { correlationId: "corr-net-0001", salesforceToken: "sf-t" }).catch((e) => e);
    });
    assert.equal(thrown?.message, "Could not reach the sales backend");
    const failed = lines.find((l) => l.event === "backend.request_failed");
    assert.equal(failed?.causeCode, "ENOTFOUND");
    assert.equal(failed?.causeHost, "sales.example");
    assert.equal(failed?.url, "http://127.0.0.1:1/sales/as-user/customer-search");
    assert.equal(failed?.correlationId, "corr-net-0001");
    assert.ok(!JSON.stringify(lines).includes("be-secret"));
    assert.ok(!JSON.stringify(lines).includes("sf-t\""), "the Salesforce token is not logged");
  });
  test("a call without the user's Salesforce token is never sent", async () => {
    const config = loadConfig(env());
    let sent = false;
    const backend = new LiveBackend(config.backend, async () => {
      sent = true;
      throw new Error("must not be called");
    });
    const thrown = await backend.searchCustomers({ limit: 1, offset: 0 }, { correlationId: "corr-0002" }).catch((e) => e);
    assert.equal(thrown?.message, "Could not verify your Salesforce access");
    assert.equal(sent, false);
  });

  // Errors that never reach the entity service (an edge proxy or the gateway) must be
  // identifiable from the MCP server's own log, without logging response bodies.
  const errorCases = [
    {
      name: "a Cloudflare challenge page (HTML 403) is logged by its title and cf-ray",
      response: () => new Response("<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>secret-ish page text</body></html>",
        { status: 403, headers: { "content-type": "text/html; charset=UTF-8", server: "cloudflare", "cf-ray": "a681cc1a9cca5138-SIN" } }),
      expect: { bodyKind: "html", htmlTitle: "Just a moment...", server: "cloudflare", cfRay: "a681cc1a9cca5138-SIN", contentType: "text/html" },
      notLogged: "secret-ish page text",
    },
    {
      name: "a gateway error code (JSON 403, e.g. 900908) is logged without its message",
      response: () => new Response(JSON.stringify({ code: "900908", message: "Resource forbidden <customer data?>", description: "detail" }),
        { status: 403, headers: { "content-type": "application/json" } }),
      expect: { bodyKind: "json", code: "900908", contentType: "application/json" },
      notLogged: "Resource forbidden",
    },
    {
      name: "a 502 with an empty body is marked as empty",
      response: () => new Response(null, { status: 502 }),
      expect: { bodyKind: "empty", status: 502 },
    },
  ];
  for (const c of errorCases) {
    test(c.name, async () => {
      const config = loadConfig(env());
      const backend = new LiveBackend(config.backend, async (url, init) => {
        if (String(url) === config.backend.tokenUrl) return fetch(url, init);
        return c.response();
      });
      let thrown;
      const lines = await captureBackendLogs(async () => {
        thrown = await backend.searchCustomers({ name: "xx", limit: 1, offset: 0 }, { correlationId: "corr-err-0001", salesforceToken: "sf-t" }).catch((e) => e);
      });
      assert.ok(thrown, "the call fails");
      const line = lines.find((l) => l.event === "backend.request" && l.outcome === "error");
      assert.ok(line, "an error line is logged");
      for (const [k, v] of Object.entries(c.expect)) assert.equal(line[k], v, k);
      if (c.notLogged) assert.ok(!JSON.stringify(lines).includes(c.notLogged), "the response body is not logged");
    });
  }
});

/** Runs fn while capturing JSON log lines written to stdout and stderr. */
async function captureBackendLogs(fn) {
  const lines = [];
  const out = console.log;
  const err = console.error;
  const grab = (line) => { try { lines.push(JSON.parse(line)); } catch { /* not a log line */ } };
  console.log = grab;
  console.error = grab;
  try {
    await fn();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    console.log = out;
    console.error = err;
  }
  return lines;
}

describe("Request IDs", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const withHeaders = (headers) => fetch(appUrl + MCP_PATH, { method: "POST", headers, body: "{}" });

  /** Runs fn while capturing JSON log lines written to stdout and stderr. */
  async function captureLogs(fn) {
    const lines = [];
    const out = console.log;
    const err = console.error;
    const grab = (line) => { try { lines.push(JSON.parse(line)); } catch { /* not a log line */ } };
    console.log = grab;
    console.error = grab;
    try {
      await fn();
      await new Promise((r) => setTimeout(r, 20)); // let 'finish' handlers run
    } finally {
      console.log = out;
      console.error = err;
    }
    return lines;
  }

  test("every response gets an X-Request-Id, even a 401", async () => {
    const res = await withHeaders({ "Content-Type": "application/json" });
    assert.equal(res.status, 401);
    assert.match(res.headers.get("x-request-id") ?? "", UUID);
  });
  test("a valid incoming X-Request-Id (from the gateway) is reused", async () => {
    const res = await withHeaders({ "Content-Type": "application/json", "X-Request-Id": "gw-1234abcd-5678" });
    assert.equal(res.headers.get("x-request-id"), "gw-1234abcd-5678");
  });
  test("an invalid incoming X-Request-Id is replaced", async () => {
    for (const bad of ["short", "has spaces in it", "x".repeat(200), "quote\"inject"]) {
      const res = await withHeaders({ "Content-Type": "application/json", "X-Request-Id": bad });
      assert.match(res.headers.get("x-request-id") ?? "", UUID, bad);
    }
  });
  test("the same ID is in the access log, the auth log, the audit line and the backend call", async () => {
    const id = "req-trace-0001";
    const lines = await captureLogs(async () => {
      const transport = new StreamableHTTPClientTransport(new URL(appUrl + MCP_PATH), {
        requestInit: { headers: { Authorization: `Bearer ${await sign()}`, "X-Request-Id": id } },
      });
      const client = new Client({ name: "test", version: "1.0.0" });
      await client.connect(transport);
      await client.callTool({ name: "search_customers", arguments: { name: "acme" } });
      await client.close();
      await withHeaders({ "Content-Type": "application/json", "X-Request-Id": "req-trace-0002" }); // no token
    });
    assert.equal(backendCalls.requests.at(-1).correlationId, id, "backend correlationId header");
    const audit = lines.find((l) => l.event === "tool.call");
    assert.equal(audit?.requestId, id);
    assert.equal(audit?.correlationId, id);
    assert.ok(lines.some((l) => l.event === "http.request" && l.requestId === id && l.status === 200 && l.user && l.tokenId));
    assert.ok(lines.some((l) => l.event === "http.request" && l.requestId === "req-trace-0002" && l.status === 401 && l.path === MCP_PATH));
    for (const l of lines) assert.ok(!JSON.stringify(l).includes("Bearer "), "no tokens in logs");
  });
  test("health checks are not access-logged", async () => {
    const lines = await captureLogs(() => fetch(appUrl + "/healthz"));
    assert.equal(lines.filter((l) => l.event === "http.request").length, 0);
  });
});

describe("Non-PII user and token references in logs", () => {
  const USER_ID = "8f1c2a4e-5b6d-4e7f-9a0b-1c2d3e4f5a6b";

  async function callAndCapture(token, name, args) {
    const lines = [];
    const out = console.log;
    const err = console.error;
    const grab = (line) => { try { lines.push(JSON.parse(line)); } catch { /* ignore */ } };
    console.log = grab;
    console.error = grab;
    try {
      const client = await connect(appUrl, token);
      await client.callTool({ name, arguments: args });
      await client.close();
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      console.log = out;
      console.error = err;
    }
    return lines;
  }

  test("Asgardeo user ID (UUID sub) and jti are logged as user and tokenId", async () => {
    const token = await sign({ jti: "tok-0123456789abcdef" }, { sub: USER_ID });
    const lines = await callAndCapture(token, "search_customers", { name: "acme" });
    const audit = lines.find((l) => l.event === "tool.call");
    assert.equal(audit.user, USER_ID);
    assert.equal(audit.tokenId, "tok-0123456789abcdef");
    assert.equal(audit.client, CLIENT_ID);
    const access = lines.find((l) => l.event === "http.request" && l.status === 200);
    assert.equal(access.user, USER_ID);
    assert.equal(access.tokenId, "tok-0123456789abcdef");
  });
  test("an email in sub is hashed, and no token or username is logged", async () => {
    const token = await sign({}, { sub: "jane.doe@example.com" });
    const lines = await callAndCapture(token, "search_customers", { name: "acme" });
    const audit = lines.find((l) => l.event === "tool.call");
    assert.match(audit.user, /^h:[0-9a-f]{16}$/);
    assert.match(audit.tokenId, /^h:[0-9a-f]{16}$/, "no jti: hash of the token");
    const all = JSON.stringify(lines);
    for (const secret of ["jane.doe@example.com", "user@example.com", token]) assert.ok(!all.includes(secret), secret);
  });
  test("the same user gets the same reference across tokens", async () => {
    const a = (await callAndCapture(await sign({}, { sub: "jane.doe@example.com" }), "search_customers", { name: "aa" })).find((l) => l.event === "tool.call");
    const b = (await callAndCapture(await sign({}, { sub: "jane.doe@example.com" }), "search_customers", { name: "bb" })).find((l) => l.event === "tool.call");
    assert.equal(a.user, b.user);
  });
  test("personal-data arguments are redacted, IDs and filters are kept", async () => {
    const token = await sign({}, { sub: USER_ID });
    const contacts = await callAndCapture(token, "search_contacts", { email: "riley.chen@globex-bank.example", name: "Riley" });
    const c = contacts.find((l) => l.event === "tool.call");
    assert.deepEqual(c.args, { email: "[redacted]", name: "[redacted]" });
    assert.ok(!JSON.stringify(contacts).includes("riley.chen@globex-bank.example"));
    const customers = await callAndCapture(token, "search_customers", { ownerEmails: ["o@example.com", "p@example.com"], salesRegions: ["EMEA"], ids: ["001000000000001AAA"] });
    const cu = customers.find((l) => l.event === "tool.call");
    assert.equal(cu.args.ownerEmails, "[2 redacted]");
    assert.deepEqual(cu.args.salesRegions, ["EMEA"]);
    assert.deepEqual(cu.args.ids, ["001000000000001AAA"]);
  });
});
