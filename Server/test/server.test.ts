import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer, type ServerDeps } from "../src/server.js";
import { createHttpApp } from "../src/http.js";
import { loadConfig } from "../src/config.js";
import { DryRunClient } from "../src/social.js";
import { Store } from "../src/store.js";
import { runDuePosts } from "../src/scheduler.js";

type ElicitHandler = (message: string) => ElicitResult;

async function connect(deps: ServerDeps, onElicit?: ElicitHandler) {
  const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: onElicit ? { elicitation: { form: {} } } : {} });
  if (onElicit) client.setRequestHandler(ElicitRequestSchema, async (req) => onElicit(req.params.message));
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(deps);
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return client;
}

const text = (r: { content?: unknown }) => (r.content as { text: string }[])[0].text;

let social: DryRunClient;
let store: Store;
let deps: ServerDeps;

beforeEach(async () => {
  social = new DryRunClient();
  store = await Store.open("");
  deps = { social, store, requireApproval: true };
});

describe("tools, resources, prompts", () => {
  it("lists all primitives with annotations and output schemas", async () => {
    const client = await connect(deps);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "cancel_scheduled_post",
      "create_post",
      "create_thread",
      "delete_post",
      "get_post_history",
      "list_scheduled_posts",
      "schedule_post",
    ]);
    const del = tools.find((t) => t.name === "delete_post")!;
    expect(del.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === "create_post")!.outputSchema).toBeDefined();

    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toEqual(expect.arrayContaining(["posts://history", "posts://scheduled"]));
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual(["draft_post", "video_script_to_posts"]);
  });

  it("rejects posts over 280 characters", async () => {
    const client = await connect(deps);
    const res = await client.callTool({ name: "create_post", arguments: { text: "x".repeat(281) } });
    expect(res.isError).toBe(true);
    expect(social.published).toHaveLength(0);
  });

  it("posts without elicitation when the client does not support it", async () => {
    const client = await connect(deps);
    const res = await client.callTool({ name: "create_post", arguments: { text: "hello MCP" } });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ text: "hello MCP", dry_run: true });
    expect(store.history()).toHaveLength(1);
  });

  it("blocks duplicates unless allow_duplicate is set", async () => {
    const client = await connect(deps);
    await client.callTool({ name: "create_post", arguments: { text: "same text" } });
    const dup = await client.callTool({ name: "create_post", arguments: { text: "  Same   TEXT " } });
    expect(dup.isError).toBe(true);
    expect(text(dup)).toMatch(/already posted/);
    const forced = await client.callTool({ name: "create_post", arguments: { text: "same text", allow_duplicate: true } });
    expect(forced.isError).toBeFalsy();
  });

  it("returns isError with the API message when posting fails", async () => {
    social.post = async () => {
      throw new Error("X API error 403: duplicate content");
    };
    const client = await connect(deps);
    const res = await client.callTool({ name: "create_post", arguments: { text: "boom" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("X API error 403");
  });

  it("posts a thread and records it in history and resources", async () => {
    const client = await connect(deps);
    const res = await client.callTool({ name: "create_thread", arguments: { posts: ["one", "two", "three"] } });
    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as { posts: unknown[] }).posts).toHaveLength(3);
    const hist = await client.readResource({ uri: "posts://history" });
    expect(JSON.parse((hist.contents[0] as { text: string }).text)).toHaveLength(3);
  });

  it("builds the draft_post prompt", async () => {
    const client = await connect(deps);
    const p = await client.getPrompt({ name: "draft_post", arguments: { source: "MCP turned 2", format: "thread" } });
    expect((p.messages[0].content as { text: string }).text).toContain("thread");
  });
});

describe("elicitation (human approval)", () => {
  it("publishes the user-edited text when approved", async () => {
    let asked = "";
    const client = await connect(deps, (message) => {
      asked = message;
      return { action: "accept", content: { approve: true, text: "edited by human" } };
    });
    const res = await client.callTool({ name: "create_post", arguments: { text: "model draft" } });
    expect(asked).toContain("model draft");
    expect(res.isError).toBeFalsy();
    expect(social.published[0].text).toBe("edited by human");
  });

  it("does not publish when the user declines", async () => {
    const client = await connect(deps, () => ({ action: "decline" }));
    const res = await client.callTool({ name: "create_post", arguments: { text: "nope" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/Not posted/);
    expect(social.published).toHaveLength(0);
  });

  it("does not publish when approve is false", async () => {
    const client = await connect(deps, () => ({ action: "accept", content: { approve: false } }));
    const res = await client.callTool({ name: "create_post", arguments: { text: "nope" } });
    expect(res.isError).toBe(true);
    expect(social.published).toHaveLength(0);
  });

  it("asks before deleting", async () => {
    const client = await connect(deps, () => ({ action: "accept", content: { approve: true } }));
    const posted = await client.callTool({ name: "create_post", arguments: { text: "to delete" } });
    const id = (posted.structuredContent as { id: string }).id;
    const res = await client.callTool({ name: "delete_post", arguments: { id } });
    expect(res.isError).toBeFalsy();
    expect(social.deleted).toEqual([id]);
    expect(store.history()).toHaveLength(0);
  });
});

describe("scheduling", () => {
  it("schedules, lists, publishes when due, and cancels", async () => {
    const client = await connect(deps);
    const past = await client.callTool({
      name: "schedule_post",
      arguments: { text: "late", publish_at: "2020-01-01T00:00:00Z" },
    });
    expect(past.isError).toBe(true);

    const soon = new Date(Date.now() + 60_000).toISOString();
    const a = await client.callTool({ name: "schedule_post", arguments: { text: "post A", publish_at: soon } });
    const b = await client.callTool({ name: "schedule_post", arguments: { text: "post B", publish_at: soon } });
    const bId = (b.structuredContent as { id: string }).id;
    expect(a.isError).toBeFalsy();

    const cancel = await client.callTool({ name: "cancel_scheduled_post", arguments: { id: bId } });
    expect(cancel.isError).toBeFalsy();

    const list = await client.callTool({ name: "list_scheduled_posts", arguments: {} });
    expect((list.structuredContent as { scheduled: unknown[] }).scheduled).toHaveLength(1);

    expect(await runDuePosts(store, social, new Date())).toBe(0);
    expect(await runDuePosts(store, social, new Date(Date.now() + 120_000))).toBe(1);
    expect(social.published.map((p) => p.text)).toEqual(["post A"]);
    expect(store.scheduled("published")).toHaveLength(1);
  });
});

describe("Streamable HTTP transport", () => {
  let http: HttpServer;
  let url: URL;
  const token = "test-token-123";

  afterEach(() => new Promise<void>((r) => http?.close(() => r())));

  async function start(authToken: string) {
    const config = loadConfig({ MCP_AUTH_TOKEN: authToken, HOST: "127.0.0.1", PORT: "0" } as NodeJS.ProcessEnv);
    const app = createHttpApp(config, deps);
    await new Promise<void>((r) => {
      http = app.listen(0, "127.0.0.1", () => r());
    });
    url = new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`);
  }

  it("rejects requests without the bearer token", async () => {
    await start(token);
    const client = new Client({ name: "test", version: "1.0.0" });
    await expect(client.connect(new StreamableHTTPClientTransport(url))).rejects.toThrow();
  });

  it("works end to end with auth, including elicitation over HTTP", async () => {
    await start(token);
    const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "accept", content: { approve: true } }));
    await client.connect(
      new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
    );
    const res = await client.callTool({ name: "create_post", arguments: { text: "over http" } });
    expect(res.isError).toBeFalsy();
    expect(social.published[0].text).toBe("over http");
    await client.close();
  });

  it("refuses to bind to a public interface without a token", () => {
    const config = loadConfig({ HOST: "0.0.0.0" } as NodeJS.ProcessEnv);
    expect(() => createHttpApp(config, deps)).toThrow(/MCP_AUTH_TOKEN/);
  });
});

describe("schedule_post date validation", () => {
  it("requires a timezone", async () => {
    const client = await connect(deps);
    const res = await client.callTool({ name: "schedule_post", arguments: { text: "tz", publish_at: "2099-01-01T10:00:00" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/timezone/);
    const okRes = await client.callTool({ name: "schedule_post", arguments: { text: "tz", publish_at: "2099-01-01T10:00:00+05:30" } });
    expect(okRes.isError).toBeFalsy();
  });
});
