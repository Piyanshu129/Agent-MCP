import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { SocialClient } from "./social.js";
import type { Store } from "./store.js";

export const SERVER_NAME = "agent-mcp-social";
export const SERVER_VERSION = "2.0.0";
export const MAX_POST_LENGTH = 280;

export interface ServerDeps {
  social: SocialClient;
  store: Store;
  requireApproval: boolean;
}

const postText = z
  .string()
  .trim()
  .min(1, "Post text cannot be empty")
  .max(MAX_POST_LENGTH, `Posts are limited to ${MAX_POST_LENGTH} characters`);

const publishedPostShape = {
  id: z.string(),
  text: z.string(),
  url: z.string(),
};

// ---------- helpers ----------

function ok<T extends Record<string, unknown>>(summary: string, data: T): CallToolResult {
  return {
    content: [{ type: "text", text: `${summary}\n\n${JSON.stringify(data, null, 2)}` }],
    structuredContent: data,
  };
}

function fail(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

type ApprovalResult = { approved: true; texts: string[]; how: string } | { approved: false; reason: string };

/**
 * Human-in-the-loop: asks the user to approve (and optionally edit) the text before it goes out,
 * using MCP elicitation. Clients without elicitation fall back to their own tool-approval UI.
 */
async function requestApproval(
  server: McpServer,
  deps: ServerDeps,
  texts: string[],
  action: string,
  relatedRequestId: string | number,
): Promise<ApprovalResult> {
  if (!deps.requireApproval) return { approved: true, texts, how: "approval disabled" };
  if (!server.server.getClientCapabilities()?.elicitation) {
    return { approved: true, texts, how: "client has no elicitation; relied on the host's tool approval" };
  }

  const single = texts.length === 1;
  const preview = texts.map((t, i) => (single ? t : `${i + 1}/${texts.length}: ${t}`)).join("\n\n");
  const properties: Record<string, object> = {
    approve: { type: "boolean", title: `Approve: ${action}?`, default: false },
  };
  if (single) {
    properties.text = {
      type: "string",
      title: "Post text (edit before approving if you like)",
      default: texts[0],
      maxLength: MAX_POST_LENGTH,
    };
  }

  try {
    const result = await server.server.elicitInput(
      {
        mode: "form",
        message: `${action}${deps.social.dryRun ? " [DRY RUN, nothing will really be posted]" : ""}\n\n${preview}`,
        requestedSchema: { type: "object", properties, required: ["approve"] } as never,
      },
      { relatedRequestId },
    );

    if (result.action !== "accept") return { approved: false, reason: `User chose to ${result.action}.` };
    if (result.content?.approve !== true) return { approved: false, reason: "User did not approve." };

    if (single && typeof result.content.text === "string") {
      const edited = postText.safeParse(result.content.text);
      if (!edited.success) return { approved: false, reason: `Edited text is invalid: ${edited.error.issues[0]?.message}` };
      return { approved: true, texts: [edited.data], how: "approved by user" };
    }
    return { approved: true, texts, how: "approved by user" };
  } catch (err) {
    return { approved: false, reason: `Could not get approval: ${errorMessage(err)}` };
  }
}

// ---------- server ----------

export function createMcpServer(deps: ServerDeps): McpServer {
  const { social, store } = deps;

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION, title: "Agent MCP: social posting" },
    {
      capabilities: { logging: {} },
      instructions:
        "Tools for publishing to X (Twitter). Posts are public and permanent: draft the text, show it to " +
        "the user, and only call create_post / create_thread / schedule_post once they are happy with it. " +
        "Use get_post_history to avoid repeating recent posts and to keep a consistent voice.",
    },
  );

  // ----- tools -----

  server.registerTool(
    "create_post",
    {
      title: "Publish a post on X",
      description:
        `Publish a single post (max ${MAX_POST_LENGTH} characters) on X, formerly Twitter. ` +
        "Optionally as a reply to an existing post. The user is asked to approve the text first.",
      inputSchema: {
        text: postText.describe("The exact text to publish"),
        reply_to_id: z.string().optional().describe("ID of a post to reply to"),
        allow_duplicate: z.boolean().optional().describe("Set true to post even if identical text was posted before"),
      },
      outputSchema: { ...publishedPostShape, dry_run: z.boolean() },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true, readOnlyHint: false },
    },
    async ({ text, reply_to_id, allow_duplicate }, extra) => {
      const dup = store.findDuplicate(text);
      if (dup && !allow_duplicate) {
        return fail(`This text was already posted on ${dup.createdAt} (${dup.url}). Rewrite it, or pass allow_duplicate=true.`);
      }

      const approval = await requestApproval(server, deps, [text], "Publish this post on X", extra.requestId);
      if (!approval.approved) return fail(`Not posted. ${approval.reason}`);

      try {
        const post = await social.post(approval.texts[0], { replyToId: reply_to_id });
        await store.addHistory([{ ...post, platform: social.platform, dryRun: social.dryRun }]);
        return ok(`Posted${social.dryRun ? " (dry run)" : ""}: ${post.url}`, { ...post, dry_run: social.dryRun });
      } catch (err) {
        return fail(`Failed to post: ${errorMessage(err)}`);
      }
    },
  );

  server.registerTool(
    "create_thread",
    {
      title: "Publish a thread on X",
      description: `Publish a thread: 2 to 25 posts, each max ${MAX_POST_LENGTH} characters, posted as replies in order.`,
      inputSchema: {
        posts: z.array(postText).min(2).max(25).describe("The posts of the thread, in order"),
      },
      outputSchema: { thread_url: z.string(), posts: z.array(z.object(publishedPostShape)), dry_run: z.boolean() },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true, readOnlyHint: false },
    },
    async ({ posts }, extra) => {
      const approval = await requestApproval(server, deps, posts, `Publish this ${posts.length}-post thread on X`, extra.requestId);
      if (!approval.approved) return fail(`Not posted. ${approval.reason}`);

      try {
        const published = await social.thread(approval.texts);
        const threadId = published[0].id;
        await store.addHistory(published.map((p) => ({ ...p, platform: social.platform, dryRun: social.dryRun, threadId })));
        return ok(`Thread posted${social.dryRun ? " (dry run)" : ""}: ${published[0].url}`, {
          thread_url: published[0].url,
          posts: published,
          dry_run: social.dryRun,
        });
      } catch (err) {
        return fail(`Failed to post thread: ${errorMessage(err)}`);
      }
    },
  );

  server.registerTool(
    "delete_post",
    {
      title: "Delete a post on X",
      description: "Permanently delete one of your posts by ID. This cannot be undone.",
      inputSchema: { id: z.string().min(1).describe("ID of the post to delete") },
      outputSchema: { id: z.string(), deleted: z.boolean() },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true, readOnlyHint: false },
    },
    async ({ id }, extra) => {
      const entry = store.getHistoryEntry(id);
      const approval = await requestApproval(
        server,
        deps,
        [entry?.text ?? `(post ${id}, not in local history)`],
        `Permanently delete post ${id}`,
        extra.requestId,
      );
      if (!approval.approved) return fail(`Not deleted. ${approval.reason}`);

      try {
        await social.delete(id);
        await store.markDeleted(id);
        return ok(`Deleted post ${id}.`, { id, deleted: true });
      } catch (err) {
        return fail(`Failed to delete: ${errorMessage(err)}`);
      }
    },
  );

  server.registerTool(
    "schedule_post",
    {
      title: "Schedule a post",
      description:
        "Queue a post to be published later. publish_at is an ISO 8601 date-time with a timezone, " +
        "e.g. 2026-12-10T09:30:00+05:30. The server must be running at that time.",
      inputSchema: {
        text: postText.describe("The exact text to publish"),
        publish_at: z
          .string()
          .refine((v) => /(Z|[+-]\d\d:?\d\d)$/i.test(v) && !Number.isNaN(Date.parse(v)), {
            message: "Use an ISO 8601 date-time with a timezone, e.g. 2026-12-10T09:30:00+05:30",
          })
          .describe("When to publish: ISO 8601 date-time with timezone, e.g. 2026-12-10T09:30:00+05:30"),
      },
      outputSchema: { id: z.string(), text: z.string(), publish_at: z.string(), status: z.string() },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true, readOnlyHint: false },
    },
    async ({ text, publish_at }, extra) => {
      const when = new Date(publish_at);
      if (when.getTime() <= Date.now()) return fail("publish_at must be in the future. Use create_post to publish now.");
      if (store.findDuplicate(text)) return fail("This text was already posted. Rewrite it before scheduling.");

      const approval = await requestApproval(server, deps, [text], `Schedule this post for ${when.toISOString()}`, extra.requestId);
      if (!approval.approved) return fail(`Not scheduled. ${approval.reason}`);

      const item = await store.schedule(approval.texts[0], when);
      server.sendResourceListChanged();
      return ok(`Scheduled for ${item.publishAt} (id ${item.id}).`, {
        id: item.id,
        text: item.text,
        publish_at: item.publishAt,
        status: item.status,
      });
    },
  );

  server.registerTool(
    "list_scheduled_posts",
    {
      title: "List scheduled posts",
      description: "List queued posts. Defaults to pending ones.",
      inputSchema: {
        status: z.enum(["pending", "published", "failed", "cancelled", "all"]).default("pending"),
      },
      outputSchema: {
        scheduled: z.array(
          z.object({
            id: z.string(),
            text: z.string(),
            publishAt: z.string(),
            status: z.string(),
            postId: z.string().optional(),
            error: z.string().optional(),
          }),
        ),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ status }) => {
      const items = store.scheduled(status === "all" ? undefined : status);
      const scheduled = items.map(({ id, text, publishAt, status, postId, error }) => ({ id, text, publishAt, status, postId, error }));
      return ok(`${scheduled.length} scheduled post(s).`, { scheduled });
    },
  );

  server.registerTool(
    "cancel_scheduled_post",
    {
      title: "Cancel a scheduled post",
      description: "Cancel a pending scheduled post by its schedule ID.",
      inputSchema: { id: z.string().min(1) },
      outputSchema: { id: z.string(), status: z.string() },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false, readOnlyHint: false },
    },
    async ({ id }) => {
      const item = store.getScheduled(id);
      if (!item) return fail(`No scheduled post with id ${id}.`);
      if (item.status !== "pending") return fail(`Cannot cancel: post is already ${item.status}.`);
      await store.updateScheduled(id, { status: "cancelled" });
      server.sendResourceListChanged();
      return ok(`Cancelled scheduled post ${id}.`, { id, status: "cancelled" });
    },
  );

  server.registerTool(
    "get_post_history",
    {
      title: "Get post history",
      description:
        "Recent posts published through this server, newest first. Use it to avoid repeats and match the user's voice.",
      inputSchema: { limit: z.number().int().min(1).max(100).default(20) },
      outputSchema: {
        posts: z.array(
          z.object({ id: z.string(), text: z.string(), url: z.string(), createdAt: z.string(), dryRun: z.boolean() }),
        ),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limit }) => {
      const posts = store.history(limit).map(({ id, text, url, createdAt, dryRun }) => ({ id, text, url, createdAt, dryRun }));
      return ok(`${posts.length} recent post(s).`, { posts });
    },
  );

  // ----- resources -----

  server.registerResource(
    "post-history",
    "posts://history",
    { title: "Post history", description: "Posts published through this server (newest first)", mimeType: "application/json" },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(store.history(100, true), null, 2) }],
    }),
  );

  server.registerResource(
    "scheduled-posts",
    "posts://scheduled",
    { title: "Scheduled posts", description: "The schedule queue", mimeType: "application/json" },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(store.scheduled(), null, 2) }],
    }),
  );

  server.registerResource(
    "post",
    new ResourceTemplate("posts://history/{id}", {
      list: async () => ({
        resources: store.history(20).map((h) => ({ uri: `posts://history/${h.id}`, name: h.text.slice(0, 60), mimeType: "application/json" })),
      }),
    }),
    { title: "A single post", description: "One post from history, by ID", mimeType: "application/json" },
    async (uri, { id }) => {
      const entry = store.getHistoryEntry(String(id));
      if (!entry) throw new Error(`No post with id ${id} in history`);
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(entry, null, 2) }] };
    },
  );

  // ----- prompts -----

  server.registerPrompt(
    "draft_post",
    {
      title: "Draft a post",
      description: "Turn a topic, notes, or an article into a post (or thread) ready for review.",
      argsSchema: {
        source: z.string().describe("Topic, notes, or full text to base the post on"),
        tone: z.string().optional().describe("e.g. casual, technical, witty"),
        format: z.enum(["single", "thread"]).optional().describe("single post or thread"),
      },
    },
    ({ source, tone, format }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Write ${format === "thread" ? "a thread of 3 to 7 posts" : "one post"} for X based on the material below.\n` +
              `Rules: each post max ${MAX_POST_LENGTH} characters; ${tone ? `tone: ${tone}; ` : ""}` +
              "lead with the most interesting point; at most 2 hashtags; no made-up facts.\n" +
              "First call get_post_history so it doesn't repeat recent posts and matches the usual voice. " +
              "Show me the draft and wait for my OK before publishing.\n\n---\n" +
              source,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "video_script_to_posts",
    {
      title: "Promote a short video",
      description: "Turn a short-video script into a hook post plus an optional explainer thread.",
      argsSchema: {
        script: z.string().describe("The video script or transcript"),
        video_url: z.string().optional().describe("Link to the video, if published"),
      },
    },
    ({ script, video_url }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              "From this short-video script, draft:\n" +
              `1. A hook post (max ${MAX_POST_LENGTH} chars)${video_url ? ` that ends with the link ${video_url}` : ""}.\n` +
              "2. An optional 3 to 5 post thread that explains the idea in more depth.\n" +
              "Keep the facts exactly as in the script. Show both drafts and wait for my OK before posting.\n\n---\n" +
              script,
          },
        },
      ],
    }),
  );

  return server;
}
