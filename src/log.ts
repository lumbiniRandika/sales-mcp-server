// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

// One JSON object per line on stdout/stderr, so platform log collectors can parse it.
// Never pass tokens, secrets or returned records to these functions.
// Lines written while a request is being handled carry its requestId automatically.

import { AsyncLocalStorage } from "node:async_hooks";

type Fields = Record<string, unknown>;

/** Request-scoped context; set by the requestContext middleware (requestContext.ts). */
export const requestScope = new AsyncLocalStorage<{ requestId: string }>();

/** The current request's ID, or undefined outside a request. */
export function currentRequestId(): string | undefined {
  return requestScope.getStore()?.requestId;
}

function write(level: "info" | "warn" | "error", event: string, fields: Fields): void {
  const requestId = currentRequestId();
  const line = JSON.stringify({
    time: new Date().toISOString(),
    level,
    event,
    ...(requestId ? { requestId } : {}),
    ...fields,
  });
  if (level === "info") console.log(line);
  else console.error(line);
}

export const log = {
  info: (event: string, fields: Fields = {}) => write("info", event, fields),
  warn: (event: string, fields: Fields = {}) => write("warn", event, fields),
  error: (event: string, fields: Fields = {}) => write("error", event, fields),
};
