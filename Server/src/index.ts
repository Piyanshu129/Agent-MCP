#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, log } from "./config.js";
import { createHttpApp } from "./http.js";
import { startScheduler } from "./scheduler.js";
import { createMcpServer, type ServerDeps } from "./server.js";
import { createSocialClient } from "./social.js";
import { Store } from "./store.js";

async function main() {
  const mode = process.argv.includes("--stdio") ? "stdio" : "http";
  const config = loadConfig();
  const social = createSocialClient(config);
  const store = await Store.open(config.dataFile);
  const deps: ServerDeps = { social, store, requireApproval: config.requireApproval };

  if (social.dryRun) log("DRY RUN mode: nothing will be posted to X. Set the TWITTER_* keys and DRY_RUN=false to post for real.");
  const stopScheduler = startScheduler(store, social, config.schedulerIntervalMs);

  if (mode === "stdio") {
    const server = createMcpServer(deps);
    await server.connect(new StdioServerTransport());
    log("Running on stdio");
    process.stdin.on("close", () => {
      stopScheduler();
      void server.close();
    });
    return;
  }

  const app = createHttpApp(config, deps);
  const { host, port } = config.http;
  const httpServer = app.listen(port, host, () => {
    log(`Streamable HTTP endpoint: http://${host}:${port}/mcp${config.http.authToken ? " (bearer auth on)" : ""}`);
  });

  const shutdown = () => {
    stopScheduler();
    httpServer.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  log("Fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
