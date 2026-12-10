// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

// HTTP hardening: security response headers (WSO2 deployment checklist) and Origin validation for
// the MCP endpoint (MCP Streamable HTTP transport, 2025-11-25: servers MUST validate Origin and
// respond 403 when it is present and invalid, to block DNS-rebinding attacks from browsers).

import type { RequestHandler } from "express";
import { log } from "./log.js";

/** Security headers on every response. Routes may override Cache-Control (e.g. public metadata). */
export function securityHeaders(): RequestHandler {
  return (_req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      // JSON-only API: nothing may load, frame or be fetched by a page that renders a response.
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; upgrade-insecure-requests",
      "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    });
    next();
  };
}

/**
 * Rejects MCP requests whose Origin header is present but not allowed. Requests without Origin
 * (server-to-server: Claude's connector backend, Claude Code, SDK clients) pass.
 */
export function originCheck(allowedOrigins: readonly string[], resourceOrigin: string): RequestHandler {
  const allowed = new Set([...allowedOrigins, resourceOrigin]);
  return (req, res, next) => {
    const origin = req.get("origin");
    if (origin === undefined || allowed.has(origin)) return next();
    log.warn("http.origin_rejected", { origin: origin.slice(0, 200) });
    res.status(403).json({ jsonrpc: "2.0", error: { code: -32000, message: "Forbidden: origin not allowed" }, id: null });
  };
}
