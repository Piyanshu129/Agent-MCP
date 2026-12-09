import { describe, it, expect, afterEach } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { McpHub } from "../src/hub.js";
import { runTurn } from "../src/agent.js";
import { createProvider, type McpConfig } from "../src/config.js";
import type { LlmProvider, Message, ModelReply } from "../src/types.js";

const serverDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../Server");

const stdioServer = {
  type: "stdio" as const,
  command: process.execPath,
  args: ["--import", "tsx", resolve(serverDir, "src/index.ts"), "--stdio"],
  cwd: serverDir,
  env: { DRY_RUN: "true", DATA_FILE: "", REQUIRE_APPROVAL: "true" },
};

/** A fake model that replays scripted replies, so the agent loop can be tested without an API key. */
class ScriptedLlm implements LlmProvider {
  readonly name = "scripted";
  readonly model = "test";
  seen: Message[][] = [];
  constructor(private replies: ModelReply[]) {}
  async generate({ messages }: { messages: Message[] }): Promise<ModelReply> {
    this.seen.push(structuredClone(messages));
    return this.replies.shift() ?? { text: "done", toolCalls: [] };
  }
}

let hub: McpHub | undefined;
afterEach(async () => {
  await hub?.close();
  hub = undefined;
});

describe("agent loop against the real server (stdio)", () => {
  it("runs parallel tool calls, passes the elicitation to the user, and returns the final text", async () => {
    const asked: string[] = [];
    hub = new McpHub(async (_server, params) => {
      asked.push(params.message);
      return { action: "accept", content: { approve: true } };
    });
    await hub.connect({ servers: { social: stdioServer } }, () => {});
    expect(hub.tools.map((t) => t.name)).toContain("create_post");

    const llm = new ScriptedLlm([
      {
        toolCalls: [
          { id: "1", name: "create_post", args: { text: "Hello from the test" } },
          { id: "2", name: "get_post_history", args: { limit: 5 } },
        ],
      },
      { text: "Posted it.", toolCalls: [] },
    ]);
    const history: Message[] = [{ role: "user", text: "post hello" }];
    const answer = await runTurn(llm, hub, history, 5);

    expect(answer).toBe("Posted it.");
    expect(asked[0]).toContain("Hello from the test");
    const toolMsg = history.find((m) => m.role === "tool");
    expect(toolMsg && toolMsg.role === "tool" && toolMsg.results.map((r) => r.isError)).toEqual([false, false]);
  }, 30_000);

  it("feeds tool errors back to the model instead of crashing", async () => {
    hub = new McpHub(async () => ({ action: "decline" }));
    await hub.connect({ servers: { social: stdioServer } }, () => {});
    const llm = new ScriptedLlm([
      { toolCalls: [{ id: "1", name: "create_post", args: { text: "x".repeat(300) } }] },
      { toolCalls: [{ id: "2", name: "no_such_tool", args: {} }] },
      { text: "Sorry, that failed.", toolCalls: [] },
    ]);
    const history: Message[] = [{ role: "user", text: "post something long" }];
    expect(await runTurn(llm, hub, history, 5)).toBe("Sorry, that failed.");
    const results = history.flatMap((m) => (m.role === "tool" ? m.results : []));
    expect(results.every((r) => r.isError)).toBe(true);
  }, 30_000);

  it("stops at maxSteps", async () => {
    hub = new McpHub(async () => ({ action: "decline" }));
    await hub.connect({ servers: { social: stdioServer } }, () => {});
    const loop = { toolCalls: [{ id: "x", name: "list_scheduled_posts", args: {} }] };
    const llm = new ScriptedLlm([loop, loop, loop, loop]);
    const answer = await runTurn(llm, hub, [{ role: "user", text: "loop" }], 2);
    expect(answer).toMatch(/Stopped after 2 steps/);
  }, 30_000);

  it("namespaces tool names when two servers expose the same tool", async () => {
    hub = new McpHub(async () => ({ action: "decline" }));
    const config: McpConfig = { servers: { a: stdioServer, b: stdioServer } };
    await hub.connect(config, () => {});
    const names = hub.tools.map((t) => t.name);
    expect(names).toContain("a__create_post");
    expect(names).toContain("b__create_post");
    const prompt = await hub.getPromptText("draft_post", { source: "MCP" });
    expect(prompt).toContain("MCP");
  }, 30_000);
});

describe("provider selection", () => {
  it("defaults to Gemini with a non-retiring alias", () => {
    const p = createProvider({ GEMINI_API_KEY: "k" } as NodeJS.ProcessEnv);
    expect(p.name).toBe("gemini");
    expect(p.model).toBe("gemini-flash-latest");
  });
  it("supports Ollama through the OpenAI-compatible adapter", () => {
    const p = createProvider({ LLM_PROVIDER: "ollama", LLM_MODEL: "qwen3:8b" } as NodeJS.ProcessEnv);
    expect(p.name).toBe("openai");
    expect(p.model).toBe("qwen3:8b");
  });
  it("explains missing keys", () => {
    expect(() => createProvider({ LLM_PROVIDER: "anthropic" } as NodeJS.ProcessEnv)).toThrow(/ANTHROPIC_API_KEY/);
  });
});
