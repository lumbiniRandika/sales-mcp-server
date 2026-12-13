// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

// Origin validation, security headers, daily cap, search-term rules, paging and text caps.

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
const ALLOWED = "https://claude.ai";

const servers = [];
const listen = (app) => new Promise((resolve) => {
  const s = app.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${s.address().port}`));
  servers.push(s);
});

let base, privateKey, kid, beUrl, appUrl, cappedUrl;
let customers = [];
const backendBodies = [];

async function sign(sub = "user-1") {
  return new SignJWT({ scope: "read_mcp", azp: CLIENT_ID })
    .setProtectedHeader({ alg: "RS256", kid, typ: "at+jwt" })
    .setIssuer(`${base}/oauth2/token`).setSubject(sub).setAudience([CLIENT_ID, RESOURCE])
    .setIssuedAt().setExpirationTime("10m").sign(privateKey);
}

const env = (extra = {}) => ({
  ASGARDEO_BASE_URL: base, MCP_RESOURCE: RESOURCE, MCP_SCOPE: "read_mcp", ASGARDEO_CLIENT_ID: CLIENT_ID,
  RATE_LIMIT_PER_MINUTE: "1000", DAILY_CALL_LIMIT: "100000", ALLOWED_ORIGINS: ALLOWED,
  BACKEND_BASE_URL: beUrl, BACKEND_TOKEN_URL: `${beUrl}/oauth2/token`, BACKEND_CLIENT_ID: "c", BACKEND_CLIENT_SECRET: "s",
  SF_TOKEN_URL: `${beUrl}/services/oauth2/token`, SF_CLIENT_ID: "sf-c", SF_CLIENT_SECRET: "sf-s",
  ...extra,
});

const rpc = (url, token, headers = {}) => fetch(url + MCP_PATH, {
  method: "POST",
  headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
});

async function connect(url, sub) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url + MCP_PATH), {
    requestInit: { headers: { Authorization: `Bearer ${await sign(sub)}` } },
  }));
  return client;
}
const parse = (r) => JSON.parse(r.content[0].text);

before(async () => {
  const keys = await generateKeyPair("RS256", { extractable: true });
  privateKey = keys.privateKey;
  kid = "k1";
  const jwk = await exportJWK(keys.publicKey);
  const idp = express();
  idp.get("/t/demo/oauth2/jwks", (_q, r) => r.json({ keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }] }));
  base = `${await listen(idp)}/t/demo`;

  const be = express();
  be.use(express.urlencoded({ extended: false }), express.json());
  be.post("/oauth2/token", (_q, r) => r.json({ access_token: "t", expires_in: 3600 }));
  // Salesforce token exchange.
  be.post("/services/oauth2/token", (_q, r) => r.json({
    access_token: "sf-t", id: "https://login.salesforce.com/id/00D000000000001/005000000000001AAA",
  }));
  be.post("/as-user/customer-search", (q, r) => {
    backendBodies.push(q.body);
    r.json(customers.slice(0, q.body.limit));
  });
  beUrl = await listen(be);

  const config = loadConfig(env());
  appUrl = await listen(createApp(config, new LiveBackend(config.backend)));
  const capped = loadConfig(env({ DAILY_CALL_LIMIT: "2" }));
  cappedUrl = await listen(createApp(capped, new LiveBackend(capped.backend)));
});

after(() => { for (const s of servers) s.close(); });

describe("Origin validation", () => {
  test("no Origin header (server-to-server): allowed", async () => {
    assert.equal((await rpc(appUrl, await sign())).status, 200);
  });
  test("allow-listed Origin: allowed", async () => {
    assert.equal((await rpc(appUrl, await sign(), { Origin: ALLOWED })).status, 200);
  });
  test("other Origin: 403, even with a valid token", async () => {
    const res = await rpc(appUrl, await sign(), { Origin: "https://evil.example" });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, -32000);
  });
  test("ALLOWED_ORIGINS must hold origins, not URLs with paths", () => {
    assert.throws(() => loadConfig(env({ ALLOWED_ORIGINS: "https://claude.ai/app" })), /must be origins/);
  });
});

describe("Security headers", () => {
  for (const [name, path, init] of [
    ["401 from the MCP endpoint", MCP_PATH, { method: "POST" }],
    ["protected-resource metadata", "/.well-known/oauth-protected-resource", {}],
  ]) {
    test(`present on ${name}`, async () => {
      const res = await fetch(appUrl + path, init);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.match(res.headers.get("content-security-policy"), /upgrade-insecure-requests/);
      assert.equal(res.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains");
    });
  }
  test("MCP responses are not cacheable", async () => {
    assert.equal((await rpc(appUrl, await sign())).headers.get("cache-control"), "no-store");
  });
});

describe("Tool limits", () => {
  test("daily cap: the call after the limit is refused", async () => {
    const client = await connect(cappedUrl, "daily-user");
    customers = [{ id: "001000000000001AAA", name: "Acme" }];
    for (let i = 0; i < 2; i++) {
      assert.equal((await client.callTool({ name: "search_customers", arguments: { name: "acme" } })).isError, undefined);
    }
    const third = await client.callTool({ name: "search_customers", arguments: { name: "acme" } });
    assert.equal(third.isError, true);
    assert.match(third.content[0].text, /Daily limit/);
    await client.close();
  });

  test("search terms with wildcards or a single character are rejected", async () => {
    const client = await connect(appUrl, "wild-user");
    for (const name of ["%", "a_b", "*", "a"]) {
      let rejected = false;
      try {
        rejected = (await client.callTool({ name: "search_customers", arguments: { name } })).isError === true;
      } catch {
        rejected = true;
      }
      assert.equal(rejected, true, `name ${JSON.stringify(name)} should be rejected`);
    }
    await client.close();
  });

  test("asks the backend for one extra record and reports truncated correctly", async () => {
    const client = await connect(appUrl, "page-user");
    customers = Array.from({ length: 4 }, (_, i) => ({ id: `00100000000000${i}AAA`, name: `Acme ${i}` }));
    let out = parse(await client.callTool({ name: "search_customers", arguments: { name: "acme", limit: 3 } }));
    assert.equal(backendBodies.at(-1).limit, 4);
    assert.equal(out.count, 3);
    assert.equal(out.truncated, true);
    out = parse(await client.callTool({ name: "search_customers", arguments: { name: "acme", limit: 5 } }));
    assert.equal(out.count, 4);
    assert.equal(out.truncated, false);
    await client.close();
  });

  test("long text values are cut to 300 characters", async () => {
    const client = await connect(appUrl, "text-user");
    customers = [{ id: "001000000000001AAA", name: "x".repeat(1000) }];
    const out = parse(await client.callTool({ name: "search_customers", arguments: { name: "xx" } }));
    assert.equal(out.items[0].name.length, 301);
    assert.ok(out.items[0].name.endsWith("…"));
    await client.close();
  });

  test("customer search always reads Salesforce, never the synced copy", async () => {
    const client = await connect(appUrl, "rt-user");
    const { tools } = await client.listTools();
    assert.equal("realTime" in tools.find((t) => t.name === "search_customers").inputSchema.properties, false);
    customers = [];
    await client.callTool({ name: "search_customers", arguments: { name: "acme" } });
    assert.equal(backendBodies.at(-1).isRealTime, true);
    await client.close();
  });
});
