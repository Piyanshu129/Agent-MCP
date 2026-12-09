import { readFile } from "node:fs/promises";
import { config as loadEnv } from "dotenv";
import type { LlmProvider } from "./types.js";
import { GeminiProvider } from "./providers/gemini.js";
import { AnthropicProvider } from "./providers/anthropic.js";
import { OpenAIProvider } from "./providers/openai.js";

loadEnv({ quiet: true });

export type ServerSpec =
  | { type: "http"; url: string; headers?: Record<string, string> }
  | { type: "stdio"; command: string; args?: string[]; env?: Record<string, string>; cwd?: string };

export interface McpConfig {
  servers: Record<string, ServerSpec>;
}

/** Replaces ${VAR} with environment values so tokens stay out of the config file. */
function expandEnv<T>(value: T): T {
  if (typeof value === "string") return value.replace(/\$\{(\w+)\}/g, (_, k) => process.env[k] ?? "") as T;
  if (Array.isArray(value)) return value.map(expandEnv) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnv(v)])) as T;
  }
  return value;
}

export async function loadMcpConfig(path = process.env.MCP_CONFIG || "mcp.config.json"): Promise<McpConfig> {
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as McpConfig;
    if (!raw.servers || !Object.keys(raw.servers).length) throw new Error(`${path} has no "servers"`);
    return expandEnv(raw);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    // No config file: talk to the local social server, like the original project did.
    const url = process.env.MCP_SERVER_URL || "http://localhost:3000/mcp";
    const token = process.env.MCP_AUTH_TOKEN;
    return { servers: { social: { type: "http", url, headers: token ? { Authorization: `Bearer ${token}` } : undefined } } };
  }
}

const DEFAULT_MODELS: Record<string, string> = {
  // "-latest" aliases follow Google's newest Flash, so a model retirement won't break the client again.
  gemini: "gemini-flash-latest",
  anthropic: "claude-sonnet-5-5",
  openai: "gpt-5-mini",
};

export function createProvider(env: NodeJS.ProcessEnv = process.env): LlmProvider {
  const provider = (env.LLM_PROVIDER || "gemini").toLowerCase();
  const model = env.LLM_MODEL || DEFAULT_MODELS[provider];
  const need = (key: string) => {
    const v = env[key];
    if (!v) throw new Error(`LLM_PROVIDER=${provider} needs ${key} in Client/.env`);
    return v;
  };

  switch (provider) {
    case "gemini":
      return new GeminiProvider(need("GEMINI_API_KEY"), model);
    case "anthropic":
    case "claude":
      return new AnthropicProvider(need("ANTHROPIC_API_KEY"), model);
    case "openai":
    case "ollama":
    case "vllm": {
      const baseURL = env.OPENAI_BASE_URL || (provider === "ollama" ? "http://localhost:11434/v1" : undefined);
      if (!baseURL && !env.OPENAI_API_KEY) throw new Error("LLM_PROVIDER=openai needs OPENAI_API_KEY (or OPENAI_BASE_URL for a local server)");
      if (provider !== "openai" && !env.LLM_MODEL) throw new Error(`Set LLM_MODEL for ${provider}, e.g. qwen3:8b`);
      return new OpenAIProvider(env.OPENAI_API_KEY ?? "", model, baseURL);
    }
    default:
      throw new Error(`Unknown LLM_PROVIDER "${provider}". Use gemini, anthropic, openai, ollama or vllm.`);
  }
}

export const MAX_STEPS = Number(process.env.MAX_AGENT_STEPS || 8);
