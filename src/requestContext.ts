// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

// One ID per HTTP request, carried through async calls, so every log line, the audit record, the
// backend correlationId header and user-facing error references share it.

import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { log, requestScope } from "./log.js";

export const REQUEST_ID_HEADER = "X-Request-Id";

// Reuse the gateway's ID (Envoy sets x-request-id) so gateway and server logs line up, but only
// if it looks like an ID: a caller must not be able to inject log content or oversized values.
const VALID_ID = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * Assigns the request ID, returns it in the X-Request-Id response header, and writes one
 * http.request access-log line when the response finishes. Health checks are not logged.
 */
export function requestContext(): RequestHandler {
  return (req, res, next) => {
    const incoming = req.get(REQUEST_ID_HEADER);
    const requestId = incoming && VALID_ID.test(incoming) ? incoming : randomUUID();
    res.set(REQUEST_ID_HEADER, requestId);

    const started = Date.now();
    // Captured now: Express rewrites req.path inside mounted routers.
    const path = req.path;
    res.on("finish", () => {
      if (path === "/healthz") return;
      const user = (req as { auth?: { extra?: { user?: { userRef?: string; tokenId?: string } } } }).auth?.extra?.user;
      requestScope.run({ requestId }, () =>
        log.info("http.request", {
          method: req.method,
          path, // no query string: it could carry user input
          status: res.statusCode,
          ms: Date.now() - started,
          user: user?.userRef, // non-PII user reference (see auth.ts userRef)
          tokenId: user?.tokenId,
        }),
      );
    });

    requestScope.run({ requestId }, next);
  };
}
