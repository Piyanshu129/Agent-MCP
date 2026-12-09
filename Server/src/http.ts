import { timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { log, type ServerConfig } from "./config.js";
import { createMcpServer, SERVER_NAME, SERVER_VERSION, type ServerDeps } from "./server.js";

const LOCAL_HOSTS = ["127.0.0.1", "localhost", "::1"];

function bearerAuth(token: string) {
  const expected = Buffer.from(token);
  return (req: Request, res: Response, next: NextFunction) => {
    const header = req.get("authorization") ?? "";
    const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
    if (given.length === expected.length && timingSafeEqual(given, expected)) return next();
    res.status(401).set("WWW-Authenticate", "Bearer").json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Unauthorized: send 'Authorization: Bearer <MCP_AUTH_TOKEN>'" },
      id: null,
    });
  };
}

/**
 * Streamable HTTP transport in stateless mode: every POST /mcp gets a fresh server + transport,
 * so there is no session map to manage and it scales behind a load balancer.
 * (The old HTTP+SSE transport this project used is deprecated in the MCP spec.)
 */
export function createHttpApp(config: ServerConfig, deps: ServerDeps) {
  const { host, authToken, allowedHosts } = config.http;
  if (!authToken && !LOCAL_HOSTS.includes(host)) {
    throw new Error(`Refusing to listen on ${host} without MCP_AUTH_TOKEN: anyone could post as you.`);
  }

  const app = createMcpExpressApp({ host, allowedHosts });

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", name: SERVER_NAME, version: SERVER_VERSION, dryRun: deps.social.dryRun });
  });

  if (authToken) app.use("/mcp", bearerAuth(authToken));

  app.post("/mcp", async (req, res) => {
    const server = createMcpServer(deps);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      log("Error handling MCP request:", err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });

  // Stateless mode has no standalone SSE stream or sessions to delete.
  const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).set("Allow", "POST").json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed. Use POST /mcp." },
      id: null,
    });
  };
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  return app;
}
