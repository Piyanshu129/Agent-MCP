import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ElicitRequestSchema, type ElicitRequest, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpConfig, ServerSpec } from "./config.js";
import type { ToolCall, ToolDef, ToolResult } from "./types.js";

export type ElicitationHandler = (server: string, params: ElicitRequest["params"]) => Promise<ElicitResult>;

/** Drops "$schema", which some LLM APIs reject in function declarations. */
function cleanSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = schema;
  return rest;
}

interface ToolRoute {
  server: string;
  tool: string;
}

/** Connects to several MCP servers at once and exposes their tools as one list, like a real MCP host. */
export class McpHub {
  readonly clients = new Map<string, Client>();
  private routes = new Map<string, ToolRoute>();
  tools: ToolDef[] = [];

  constructor(private readonly onElicit: ElicitationHandler) {}

  private transportFor(spec: ServerSpec): Transport {
    if (spec.type === "stdio") {
      return new StdioClientTransport({
        command: spec.command,
        args: spec.args,
        cwd: spec.cwd,
        env: { ...getDefaultEnvironment(), ...spec.env },
        stderr: "inherit",
      });
    }
    return new StreamableHTTPClientTransport(new URL(spec.url), { requestInit: { headers: spec.headers } });
  }

  async connect(config: McpConfig, log: (msg: string) => void = console.log): Promise<void> {
    for (const [name, spec] of Object.entries(config.servers)) {
      const client = new Client(
        { name: "agent-mcp-client", version: "2.0.0" },
        { capabilities: { elicitation: { form: {} } } },
      );
      client.setRequestHandler(ElicitRequestSchema, (req) => this.onElicit(name, req.params));
      try {
        await client.connect(this.transportFor(spec));
        this.clients.set(name, client);
        log(`✓ connected to "${name}"`);
      } catch (err) {
        log(`✗ could not connect to "${name}": ${err instanceof Error ? err.message : err}`);
      }
    }
    if (!this.clients.size) throw new Error("No MCP servers connected. Is the server running?");
    await this.refreshTools();
  }

  /** Tool names are namespaced (server__tool) only when two servers share a name. */
  async refreshTools(): Promise<void> {
    const all: { server: string; tool: Awaited<ReturnType<Client["listTools"]>>["tools"][number] }[] = [];
    for (const [server, client] of this.clients) {
      let cursor: string | undefined;
      do {
        const page = await client.listTools({ cursor });
        all.push(...page.tools.map((tool) => ({ server, tool })));
        cursor = page.nextCursor;
      } while (cursor);
    }

    const counts = new Map<string, number>();
    for (const { tool } of all) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);

    this.routes.clear();
    this.tools = all.map(({ server, tool }) => {
      const exposed = (counts.get(tool.name)! > 1 ? `${server}__${tool.name}` : tool.name).slice(0, 64);
      this.routes.set(exposed, { server, tool: tool.name });
      return {
        name: exposed,
        description: tool.description ?? tool.title ?? tool.name,
        inputSchema: cleanSchema(tool.inputSchema as Record<string, unknown>),
      };
    });
  }

  async callTool(call: ToolCall): Promise<ToolResult> {
    const route = this.routes.get(call.name);
    if (!route) return { id: call.id, name: call.name, content: `Unknown tool "${call.name}"`, isError: true };
    try {
      const res = await this.clients.get(route.server)!.callTool({ name: route.tool, arguments: call.args });
      const parts = (res.content as { type: string; text?: string }[] | undefined) ?? [];
      const text = parts.map((p) => (p.type === "text" ? p.text : `[${p.type} content]`)).join("\n");
      const content = text || (res.structuredContent ? JSON.stringify(res.structuredContent) : "(no output)");
      return { id: call.id, name: call.name, content, isError: Boolean(res.isError) };
    } catch (err) {
      // Transport/protocol errors are reported back to the model instead of crashing the loop.
      return { id: call.id, name: call.name, content: `Tool call failed: ${err instanceof Error ? err.message : err}`, isError: true };
    }
  }

  async listPrompts() {
    const out: { server: string; name: string; description?: string; args: string[] }[] = [];
    for (const [server, client] of this.clients) {
      if (!client.getServerCapabilities()?.prompts) continue;
      const { prompts } = await client.listPrompts();
      for (const p of prompts) out.push({ server, name: p.name, description: p.description, args: (p.arguments ?? []).map((a) => a.name) });
    }
    return out;
  }

  /** Expands an MCP prompt into plain user text for the conversation. */
  async getPromptText(name: string, args: Record<string, string>): Promise<string> {
    for (const client of this.clients.values()) {
      if (!client.getServerCapabilities()?.prompts) continue;
      const { prompts } = await client.listPrompts();
      if (!prompts.some((p) => p.name === name)) continue;
      const res = await client.getPrompt({ name, arguments: args });
      return res.messages
        .map((m) => (m.content.type === "text" ? m.content.text : ""))
        .filter(Boolean)
        .join("\n\n");
    }
    throw new Error(`No server has a prompt called "${name}"`);
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.clients.values()].map((c) => c.close()));
  }
}
