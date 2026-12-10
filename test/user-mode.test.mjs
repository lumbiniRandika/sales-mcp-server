// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

// SF_AUTH_MODE=user: the server exchanges the caller's Asgardeo token at a (fake) Salesforce token
// endpoint and sends the resulting user token to the (fake) entity service's /as-user routes.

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
const SF_SECRET = "sf-consumer-secret-do-not-log";
const JWT_TYPE = "urn:ietf:params:oauth:token-type:jwt";

const servers = [];
function listen(app) {
  return new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${s.address().port}`));
    servers.push(s);
  });
}

let base;
let privateKey;
let kid;
let fakeUrl;   // fake Choreo token endpoint + entity service + Salesforce token endpoint
let appUrl;

const sf = { exchanges: [], rejectSubjects: new Set(), revoked: new Set(), counter: 0 };
const backend = { requests: [] };

async function sign(sub = "user-1") {
  return new SignJWT({ scope: "read_mcp", azp: CLIENT_ID, client_id: CLIENT_ID, email: `${sub}@example.com` })
    .setProtectedHeader({ alg: "RS256", kid, typ: "at+jwt" })
    .setIssuer(`${base}/oauth2/token`)
    .setSubject(sub)
    .setAudience([CLIENT_ID, RESOURCE])
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(privateKey);
}

function env(extra = {}) {
  return {
    ASGARDEO_BASE_URL: base,
    MCP_RESOURCE: RESOURCE,
    MCP_SCOPE: "read_mcp",
    ASGARDEO_CLIENT_ID: CLIENT_ID,
    RATE_LIMIT_PER_MINUTE: "1000",
    DAILY_CALL_LIMIT: "100000",
    BACKEND_BASE_URL: fakeUrl,
    BACKEND_TOKEN_URL: `${fakeUrl}/oauth2/token`,
    BACKEND_CLIENT_ID: "be-client",
    BACKEND_CLIENT_SECRET: "be-secret",
    SF_AUTH_MODE: "user",
    SF_TOKEN_URL: `${fakeUrl}/services/oauth2/token`,
    SF_CLIENT_ID: "sf-consumer-key",
    SF_CLIENT_SECRET: SF_SECRET,
    ...extra,
  };
}

async function connect(token) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(appUrl + MCP_PATH), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return client;
}

const parse = (result) => JSON.parse(result.content[0].text);
const subjectOf = (jwt) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString()).sub;

before(async () => {
  const keys = await generateKeyPair("RS256", { extractable: true });
  privateKey = keys.privateKey;
  kid = "test-key";
  const jwk = await exportJWK(keys.publicKey);
  const idp = express();
  idp.get("/t/demo/oauth2/jwks", (_req, res) => res.json({ keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }] }));
  base = `${await listen(idp)}/t/demo`;

  const fake = express();
  fake.use(express.urlencoded({ extended: false }), express.json());

  // Choreo client-credentials token endpoint (the server's own app).
  fake.post("/oauth2/token", (_req, res) => res.json({ access_token: "be-token", token_type: "Bearer", expires_in: 3600 }));

  // Salesforce token exchange endpoint.
  fake.post("/services/oauth2/token", (req, res) => {
    sf.exchanges.push({ ...req.body });
    const b = req.body;
    if (b.grant_type !== "urn:ietf:params:oauth:grant-type:token-exchange" || b.client_id !== "sf-consumer-key" || b.client_secret !== SF_SECRET) {
      return res.status(400).json({ error: "invalid_client", error_description: "invalid client credentials" });
    }
    const sub = subjectOf(b.subject_token);
    if (sf.rejectSubjects.has(sub)) {
      return res.status(400).json({ error: "invalid_grant", error_description: "no unique active user" });
    }
    sf.counter += 1;
    res.json({
      access_token: `sf-${sub}-${sf.counter}`,
      instance_url: "https://example.my.salesforce.com",
      id: `https://login.salesforce.com/id/00D000000000001/005${String(sf.counter).padStart(15, "0")}`,
      token_type: "Bearer",
      scope: "api",
    });
  });

  // Entity service, user-mode routes.
  // A field the user can't read: the entity service answers 403 SALESFORCE_FIELD_ACCESS.
  fake.post("/as-user/opportunities/search", (req, res, next) => {
    if (req.body?.nameContains !== "hidden") return next();
    backend.requests.push({ path: req.path, sfToken: req.get("x-salesforce-token"), body: req.body });
    res.status(403).json({ code: "SALESFORCE_FIELD_ACCESS", message: "x", missing: "Opportunity.Opportunity_Owning_BU__c<script>" });
  });
  fake.post("/as-user/access-check", (req, res) => {
    backend.requests.push({ path: req.path, sfToken: req.get("x-salesforce-token"), body: req.body });
    res.json({ describeCalls: 12, routes: [
      { route: "customer-search", ok: true, missing: [] },
      { route: "contacts/search", ok: false, missing: ["Contact.State__c", "Project_Contact__c (object)"] },
      { route: "opportunities/search", ok: false, missing: ["Opportunity.Opportunity_Owning_BU__c"] },
      { route: "opportunities/stage-history/search", ok: true, missing: [] },
      { route: "opportunity-line-items/search", ok: true, missing: [] },
      { route: "opportunity-contacts/search", ok: true, missing: [] },
      { route: "opportunities/activities/search", ok: true, missing: [] },
    ] });
  });
  fake.post(["/as-user/customer-search", "/as-user/contacts/search", "/as-user/opportunities/search", "/as-user/whoami",
    "/as-user/opportunity-line-items/search", "/as-user/opportunity-contacts/search", "/as-user/opportunities/activities/search"], (req, res) => {
    const sfToken = req.get("x-salesforce-token");
    backend.requests.push({ path: req.path, sfToken, auth: req.get("authorization"), body: req.body });
    if (req.get("authorization") !== "Bearer be-token") return res.status(401).json({ message: "gateway" });
    if (!sfToken) return res.status(401).json({ message: "X-Salesforce-Token is required", code: "SALESFORCE_TOKEN_MISSING" });
    if (sf.revoked.has(sfToken)) return res.status(401).json({ message: "Salesforce rejected the token", code: "SALESFORCE_TOKEN_REJECTED" });
    if (req.path === "/as-user/whoami") {
      // One object, as the real entity service answers.
      return res.json({
        userId: "005A", organizationId: "00D", username: "u@example.com", role: "Sales Rep", profile: "Sales User",
        manager: { name: "Raj", email: "raj@example.com", phone: "must not leak" }, timeZone: "Asia/Colombo", secret: "must not leak",
      });
    }
    res.json([{ id: "001000000000001AAA", name: "Acme Logistics", internalNote: "must not leak" }]);
  });
  // Discovery routes.
  fake.post(["/as-user/recent", "/as-user/search"], (req, res) => {
    const sfToken = req.get("x-salesforce-token");
    backend.requests.push({ path: req.path, sfToken, body: req.body });
    if (!sfToken) return res.status(401).json({ code: "SALESFORCE_TOKEN_MISSING" });
    if (req.path === "/as-user/recent") {
      const rows = Array.from({ length: 4 }, (_, i) => ({ id: `00600000000000${i}AAA`, name: `Deal ${i}`, type: req.body.object, lastViewedDate: "2026-12-07", extra: "x" }));
      return res.json(rows.slice(0, req.body.limit));
    }
    res.json({
      accounts: [{ id: "001A", name: "Acme", owner: { name: "Jane", email: "j@x.com", phone: "must not leak" }, internalNote: "must not leak" }],
      contacts: Array.from({ length: req.body.limit }, (_, i) => ({ id: `003${i}`, name: `C ${i}`, accountName: "Acme" })),
      opportunities: [],
    });
  });
  // Report routes.
  fake.post("/as-user/reports/search", (req, res) => {
    backend.requests.push({ path: req.path, sfToken: req.get("x-salesforce-token"), body: req.body });
    const rows = Array.from({ length: 3 }, (_, i) => ({
      id: `00O00000000000${i}AAA`, name: `Pipeline ${i}`, folderName: "Sales", format: "Summary", developerName: "x", internal: "must not leak",
    }));
    res.json(rows.slice(0, req.body.limit));
  });
  // Integration-user routes must never be called in user mode.
  fake.post("/customer-search", (req, res) => {
    backend.requests.push({ path: req.path });
    res.json([]);
  });
  fakeUrl = await listen(fake);

  const config = loadConfig(env());
  appUrl = await listen(createApp(config, new LiveBackend(config.backend)));
});

after(() => {
  for (const s of servers) s.close();
});

describe("user-mode configuration", () => {
  test("requires the Salesforce settings", () => {
    assert.throws(() => loadConfig(env({ SF_TOKEN_URL: "" })), /SF_TOKEN_URL is required/);
    assert.throws(() => loadConfig(env({ SF_CLIENT_SECRET: "" })), /SF_CLIENT_SECRET is required/);
    assert.throws(() => loadConfig(env({ ASGARDEO_CLIENT_ID: "" })), /ASGARDEO_CLIENT_ID is required/);
  });
  test("rejects unknown modes, token types and non-token URLs", () => {
    assert.throws(() => loadConfig(env({ SF_AUTH_MODE: "both" })), /SF_AUTH_MODE must be/);
    assert.throws(() => loadConfig(env({ SF_SUBJECT_TOKEN_TYPE: "saml" })), /SF_SUBJECT_TOKEN_TYPE must be/);
    assert.throws(() => loadConfig(env({ SF_TOKEN_URL: "https://example.my.salesforce.com/" })), /must end with \/services\/oauth2\/token/);
    assert.throws(() => loadConfig(env({ SF_TOKEN_TTL_SECONDS: "7200" })), /SF_TOKEN_TTL_SECONDS must be/);
  });
  test("integration mode is the default and needs no Salesforce settings", () => {
    const c = loadConfig(env({ SF_AUTH_MODE: "", SF_TOKEN_URL: "", SF_CLIENT_ID: "", SF_CLIENT_SECRET: "" }));
    assert.equal(c.salesforceAuthMode, "integration");
    assert.equal(c.salesforce, undefined);
    assert.equal(c.backend.pathPrefix, "");
  });
});

describe("token exchange", () => {
  test("lists the whoami tool in user mode", async () => {
    const client = await connect(await sign("user-list"));
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === "salesforce_whoami"));
    assert.ok(tools.some((t) => t.name === "check_salesforce_access"));
    assert.ok(tools.some((t) => t.name === "search_reports"));
    assert.equal(tools.some((t) => t.name === "run_report"), false, "reports are listed, not run");
    const instructions = client.getInstructions();
    assert.match(instructions, /already has a check_salesforce_access result, use it/);
    assert.match(instructions, /call check_salesforce_access once/);
    const customers = tools.find((t) => t.name === "search_customers");
    assert.equal("realTime" in customers.inputSchema.properties, false, "realTime is hidden in user mode");
    for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true);
    await client.close();
  });

  test("exchanges the caller's token and calls the /as-user route with it", async () => {
    const token = await sign("user-a");
    const client = await connect(token);
    const before = sf.exchanges.length;
    const out = parse(await client.callTool({ name: "search_customers", arguments: { name: "acme" } }));
    assert.equal(out.items[0].name, "Acme Logistics");
    assert.equal(out.items[0].internalNote, undefined);

    const exchange = sf.exchanges.at(-1);
    assert.equal(sf.exchanges.length, before + 1);
    assert.equal(exchange.subject_token, token);
    assert.equal(exchange.subject_token_type, JWT_TYPE);
    assert.equal(exchange.scope, "api");

    const call = backend.requests.at(-1);
    assert.equal(call.path, "/as-user/customer-search");
    assert.equal(call.body.isRealTime, true, "user mode always reads Salesforce, never the synced copy");
    assert.match(call.sfToken, /^sf-user-a-\d+$/);
    assert.equal(call.auth, "Bearer be-token", "the gateway still gets the server's own token");
    await client.close();
  });

  test("reuses the exchanged token for the same user", async () => {
    const client = await connect(await sign("user-b"));
    await client.callTool({ name: "search_customers", arguments: { name: "acme" } });
    const count = sf.exchanges.length;
    await client.callTool({ name: "search_customers", arguments: { name: "acme" } });
    assert.equal(sf.exchanges.length, count);
    await client.close();
  });

  test("keeps users apart: each user gets their own Salesforce token", async () => {
    const c1 = await connect(await sign("user-c"));
    const c2 = await connect(await sign("user-d"));
    await c1.callTool({ name: "search_customers", arguments: { name: "acme" } });
    const t1 = backend.requests.at(-1).sfToken;
    await c2.callTool({ name: "search_customers", arguments: { name: "acme" } });
    const t2 = backend.requests.at(-1).sfToken;
    assert.match(t1, /^sf-user-c-/);
    assert.match(t2, /^sf-user-d-/);
    await c1.close();
    await c2.close();
  });

  test("a failed exchange returns a clear error and never calls the backend", async () => {
    sf.rejectSubjects.add("no-sf-user");
    const client = await connect(await sign("no-sf-user"));
    const calls = backend.requests.length;
    const result = await client.callTool({ name: "search_customers", arguments: { name: "acme" } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Salesforce access could not be verified/);
    assert.equal(backend.requests.length, calls, "no fallback call to any route");
    await client.close();
  });

  test("a token Salesforce rejects is dropped and exchanged once more", async () => {
    const client = await connect(await sign("user-e"));
    await client.callTool({ name: "search_customers", arguments: { name: "acme" } });
    const first = backend.requests.at(-1).sfToken;
    sf.revoked.add(first);
    const count = sf.exchanges.length;
    const out = parse(await client.callTool({ name: "search_customers", arguments: { name: "acme" } }));
    assert.equal(out.count, 1);
    assert.equal(sf.exchanges.length, count + 1);
    assert.notEqual(backend.requests.at(-1).sfToken, first);
    await client.close();
  });

  test("salesforce_whoami returns only the identity fields", async () => {
    const client = await connect(await sign("user-f"));
    const out = parse(await client.callTool({ name: "salesforce_whoami", arguments: {} }));
    assert.equal(out.items[0].userId, "005A");
    assert.equal(out.items[0].secret, undefined);
    assert.equal(out.items[0].role, "Sales Rep");
    assert.equal(out.items[0].timeZone, "Asia/Colombo");
    assert.deepEqual(out.items[0].manager, { name: "Raj", email: "raj@example.com" });
    assert.equal(backend.requests.at(-1).path, "/as-user/whoami");
    await client.close();
  });

  test("ownedByMe filters by the Salesforce user from the token exchange, with no extra call", async () => {
    const client = await connect(await sign("user-mine"));
    await client.callTool({ name: "search_customers", arguments: { name: "acme" } });
    const exchange = sf.exchanges.length;
    const me = `005${String(sf.counter).padStart(15, "0")}`;

    await client.callTool({ name: "search_opportunities", arguments: { ownedByMe: true } });
    let call = backend.requests.at(-1);
    assert.equal(call.path, "/as-user/opportunities/search");
    assert.deepEqual(call.body.ownerIds, [me]);

    await client.callTool({ name: "search_customers", arguments: { ownedByMe: true } });
    call = backend.requests.at(-1);
    assert.deepEqual(call.body.ownerIds, [me]);
    assert.equal(sf.exchanges.length, exchange, "the cached exchange supplies the user ID");
    await client.close();
  });

  test("ownerEmails go to customerOwnersAnyRole, which the Salesforce path applies", async () => {
    const client = await connect(await sign("user-owners"));
    await client.callTool({ name: "search_customers", arguments: { ownerEmails: ["owner@example.com"] } });
    const body = backend.requests.at(-1).body;
    assert.deepEqual(body.customerOwnersAnyRole, ["owner@example.com"]);
    assert.equal(body.customerOwners, undefined);
    await client.close();
  });

  test("get_account_overview reads all three as the user and counts as one call", async () => {
    const client = await connect(await sign("user-overview"));
    const before = backend.requests.length;
    const out = parse(await client.callTool({ name: "get_account_overview", arguments: { accountId: "001000000000001AAA" } }));
    const calls = backend.requests.slice(before);
    assert.equal(calls.length, 3);
    for (const c of calls) assert.match(c.sfToken, /^sf-user-overview-\d+$/);
    assert.equal(calls.find((c) => c.path === "/as-user/customer-search").body.isRealTime, true);
    assert.equal(out.account.id, "001000000000001AAA");
    await client.close();
  });

  test("get_opportunity_overview reads all four as the user and counts as one call", async () => {
    const client = await connect(await sign("user-opp-overview"));
    const before = backend.requests.length;
    const res = await client.callTool({ name: "get_opportunity_overview", arguments: { opportunityId: "006000000000001AAA" } });
    assert.notEqual(res.isError, true);
    const calls = backend.requests.slice(before);
    assert.deepEqual(calls.map((c) => c.path).sort(), ["/as-user/opportunities/activities/search", "/as-user/opportunities/search",
      "/as-user/opportunity-contacts/search", "/as-user/opportunity-line-items/search"]);
    for (const c of calls) assert.match(c.sfToken, /^sf-user-opp-overview-\d+$/);
    await client.close();
  });

  test("check_salesforce_access lists what is missing per tool", async () => {
    const client = await connect(await sign("user-access"));
    const out = parse(await client.callTool({ name: "check_salesforce_access", arguments: {} }));
    const call = backend.requests.at(-1);
    assert.equal(call.path, "/as-user/access-check");
    assert.match(call.sfToken, /^sf-user-access-\d+$/);
    assert.equal(out.allToolsAvailable, false);
    const byTool = Object.fromEntries(out.tools.map((t) => [t.tool, t]));
    assert.deepEqual(byTool.search_contacts.missing, ["Contact.State__c", "Project_Contact__c (object)"]);
    assert.deepEqual(byTool.search_opportunities.missing, ["Opportunity.Opportunity_Owning_BU__c"]);
    assert.deepEqual(byTool.get_account_overview.missing,
      ["Contact.State__c", "Opportunity.Opportunity_Owning_BU__c", "Project_Contact__c (object)"]);
    assert.deepEqual(byTool.get_opportunity_overview.missing, ["Opportunity.Opportunity_Owning_BU__c"]);
    assert.equal(byTool.search_customers.ok, true);
    assert.equal(byTool.get_opportunity_stage_history.ok, true);
    assert.ok(out.note);
    await client.close();
  });

  test("a hidden field is reported by name and points to check_salesforce_access", async () => {
    const client = await connect(await sign("user-hidden"));
    const res = await client.callTool({ name: "search_opportunities", arguments: { nameContains: "hidden" } });
    assert.equal(res.isError, true);
    const text = res.content[0].text;
    assert.match(text, /can't read Opportunity\.Opportunity_Owning_BU__c/);
    assert.match(text, /check_salesforce_access/);
    assert.doesNotMatch(text, /<script>/, "only API-name characters reach the model");
    await client.close();
  });

  test("get_recent_records reads RecentlyViewed as the user, one extra for truncated", async () => {
    const client = await connect(await sign("user-recent"));
    const out = parse(await client.callTool({ name: "get_recent_records", arguments: { object: "Opportunity", limit: 3 } }));
    const call = backend.requests.at(-1);
    assert.equal(call.path, "/as-user/recent");
    assert.deepEqual(call.body, { object: "Opportunity", limit: 4 });
    assert.match(call.sfToken, /^sf-user-recent-\d+$/);
    assert.equal(out.count, 3);
    assert.equal(out.truncated, true);
    assert.equal(out.items[0].extra, undefined);
    let rejected = false;
    try {
      rejected = (await client.callTool({ name: "get_recent_records", arguments: { object: "User" } })).isError === true;
    } catch {
      rejected = true;
    }
    assert.equal(rejected, true, "only Account, Contact and Opportunity");
    await client.close();
  });

  test("search_sales groups matches, trims fields and keeps the term out of the logs", async () => {
    const lines = [];
    const orig = console.log;
    console.log = (l) => lines.push(String(l));
    let out;
    try {
      const client = await connect(await sign("user-search"));
      out = parse(await client.callTool({ name: "search_sales", arguments: { term: "Zyxwvu Holdings", limit: 2 } }));
      await client.close();
    } finally {
      console.log = orig;
    }
    const call = backend.requests.at(-1);
    assert.equal(call.path, "/as-user/search");
    assert.deepEqual(call.body, { term: "Zyxwvu Holdings", limit: 3 });
    assert.equal(out.accounts.items[0].name, "Acme");
    assert.equal(out.accounts.items[0].internalNote, undefined);
    assert.deepEqual(out.accounts.items[0].owner, { name: "Jane", email: "j@x.com" });
    assert.equal(out.contacts.count, 2);
    assert.equal(out.contacts.truncated, true);
    assert.equal(out.opportunities.count, 0);
    const text = lines.join("\n");
    assert.match(text, /"tool":"search_sales"/);
    assert.ok(!text.includes("Zyxwvu"), "the search term is redacted in the audit log");
  });

  test("search_sales rejects one-character and wildcard terms", async () => {
    const client = await connect(await sign("user-search-bad"));
    for (const term of ["a", "ac%"]) {
      let rejected = false;
      try {
        rejected = (await client.callTool({ name: "search_sales", arguments: { term } })).isError === true;
      } catch {
        rejected = true;
      }
      assert.equal(rejected, true, term);
    }
    await client.close();
  });

  test("search_reports reads reports as the user, trims fields and redacts the name in logs", async () => {
    const lines = [];
    const orig = console.log;
    console.log = (l) => lines.push(String(l));
    let out;
    try {
      const client = await connect(await sign("user-reports"));
      out = parse(await client.callTool({ name: "search_reports", arguments: { nameContains: "Qwertyx pipeline", limit: 2 } }));
      await client.close();
    } finally {
      console.log = orig;
    }
    const call = backend.requests.at(-1);
    assert.equal(call.path, "/as-user/reports/search");
    assert.match(call.sfToken, /^sf-user-reports-/);
    assert.deepEqual(call.body, { nameContains: "Qwertyx pipeline", limit: 3, offset: 0 });
    assert.equal(out.count, 2);
    assert.equal(out.truncated, true);
    assert.deepEqual(Object.keys(out.items[0]).sort(), ["folderName", "format", "id", "name"]);
    assert.ok(!lines.join("\n").includes("Qwertyx"), "the report name is redacted in the audit log");
  });

  test("never calls the integration-user routes", () => {
    assert.equal(backend.requests.filter((r) => !r.path.startsWith("/as-user/")).length, 0);
  });
});

describe("token exchange logging", () => {
  test("logs the exchange without tokens or the consumer secret", async () => {
    const lines = [];
    const orig = { log: console.log, error: console.error };
    console.log = (l) => lines.push(String(l));
    console.error = (l) => lines.push(String(l));
    let token;
    try {
      token = await sign("user-g");
      const client = await connect(token);
      await client.callTool({ name: "search_customers", arguments: { name: "acme" } });
      await client.close();
    } finally {
      console.log = orig.log;
      console.error = orig.error;
    }
    const text = lines.join("\n");
    assert.match(text, /"event":"salesforce.exchange"/);
    assert.ok(!text.includes(SF_SECRET), "consumer secret must not be logged");
    assert.ok(!text.includes(token), "Asgardeo token must not be logged");
    assert.ok(!/sf-user-g-\d+/.test(text), "Salesforce token must not be logged");
  });
});

