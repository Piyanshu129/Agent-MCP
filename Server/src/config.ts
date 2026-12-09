import { config as loadEnv } from "dotenv";

// quiet: dotenv must never print to stdout, because stdout is the MCP channel in stdio mode.
loadEnv({ quiet: true });

export interface ServerConfig {
  /** Use a fake client that never calls X. On automatically when X keys are missing. */
  dryRun: boolean;
  twitter: {
    appKey?: string;
    appSecret?: string;
    accessToken?: string;
    accessSecret?: string;
  };
  /** Ask the user to approve posts via MCP elicitation when the client supports it. */
  requireApproval: boolean;
  /** Where post history and the schedule queue are stored. Empty = in memory only. */
  dataFile: string;
  http: {
    host: string;
    port: number;
    /** Bearer token required on /mcp. Empty = no auth (only allowed on localhost). */
    authToken: string;
    allowedHosts?: string[];
  };
  schedulerIntervalMs: number;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const twitter = {
    appKey: env.TWITTER_API_KEY || undefined,
    appSecret: env.TWITTER_API_SECRET || undefined,
    accessToken: env.TWITTER_ACCESS_TOKEN || undefined,
    accessSecret: env.TWITTER_ACCESS_TOKEN_SECRET || undefined,
  };
  const hasKeys = Object.values(twitter).every(Boolean);

  return {
    dryRun: bool(env.DRY_RUN, !hasKeys),
    twitter,
    requireApproval: bool(env.REQUIRE_APPROVAL, true),
    dataFile: env.DATA_FILE ?? "./data/store.json",
    http: {
      host: env.HOST || "127.0.0.1",
      port: Number(env.PORT || 3000),
      authToken: env.MCP_AUTH_TOKEN || "",
      allowedHosts: env.ALLOWED_HOSTS ? env.ALLOWED_HOSTS.split(",").map((h) => h.trim()) : undefined,
    },
    schedulerIntervalMs: Number(env.SCHEDULER_INTERVAL_MS || 15_000),
  };
}

/** Logs go to stderr so they never corrupt the stdio MCP stream. */
export const log = (...args: unknown[]) => console.error("[agent-mcp]", ...args);
