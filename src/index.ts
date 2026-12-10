// Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com). All Rights Reserved.
//
// This software is the property of WSO2 LLC. and its suppliers, if any.
// Dissemination of any information or reproduction of any material contained
// herein in any form is strictly forbidden, unless permitted by WSO2 expressly.
// You may not alter or remove any copyright or other notice from copies of this content.

import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { LiveBackend } from "./backend/live.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { log } from "./log.js";
import { createApp } from "./server.js";

// Local runs: a .env file in the working directory wins over inherited shell variables, so a
// developer's unrelated ASGARDEO_* exports cannot silently point the server at another org.
// Deployed environments have no .env and use the platform's environment variables.
const envFile = process.env["ENV_FILE"] ?? ".env";
if (existsSync(envFile)) {
  const values = parseEnv(readFileSync(envFile, "utf8"));
  const overridden = Object.keys(values).filter((k) => process.env[k] !== undefined && process.env[k] !== values[k]);
  Object.assign(process.env, values);
  log.info("config.env_file", { file: envFile, overridden });
}

let config: Config;
try {
  config = loadConfig();
} catch (error) {
  if (error instanceof ConfigError) {
    log.error("config.invalid", { message: error.message });
    process.exit(1);
  }
  throw error;
}

// Older builds had a mock backend selected by BACKEND_MODE; it no longer exists.
if (process.env["BACKEND_MODE"] !== undefined) {
  log.warn("config.ignored", { variable: "BACKEND_MODE", message: "Ignored: the server always calls the sales entity service" });
}

const app = createApp(config, new LiveBackend(config.backend));

const server = app.listen(config.port, "0.0.0.0", () => {
  log.info("server.started", {
    port: config.port,
    // Client ID and URLs only; the client secret is never logged.
    backend: {
      baseUrl: config.backend.baseUrl,
      tokenUrl: config.backend.tokenUrl,
      clientId: config.backend.clientId,
      scopes: config.backend.scopes || null,
      timeoutMs: config.backend.timeoutMs,
      pathPrefix: config.backend.pathPrefix || null,
    },
    // Consumer key and URL only; the consumer secret is never logged.
    salesforceAuthMode: config.salesforceAuthMode,
    salesforce: config.salesforce
      ? {
          tokenUrl: config.salesforce.tokenUrl,
          clientId: config.salesforce.clientId,
          subjectTokenType: config.salesforce.subjectTokenType,
          scope: config.salesforce.scope,
          tokenTtlSeconds: config.salesforce.tokenTtlSeconds,
        }
      : null,
    auth: {
      issuer: config.auth.issuer,
      resource: config.auth.resource.href,
      scopes: config.auth.requiredScopes,
      clientId: config.auth.clientId ?? null,
      requiredGroups: config.auth.requiredGroups,
      metadataUrl: config.auth.metadataUrl.href,
    },
  });
});

function shutdown(signal: string): void {
  log.info("server.stopping", { signal });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
