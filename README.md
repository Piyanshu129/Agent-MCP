# 🤖 Agent-MCP: social posting over the Model Context Protocol

An **MCP server** that lets AI agents publish to **X (Twitter)**: posts, threads, scheduling, deletes and post history, with a **human approval step** before anything goes public. Plus a **terminal agent** that can drive it with Gemini, Claude, OpenAI, or a local model (Ollama / vLLM).

Started in 2025 as a learning project, rebuilt in v2 for the current MCP spec.

```
┌──────────────────────┐   Streamable HTTP or stdio   ┌───────────────────────────┐
│  Client (agent)      │ ─────────────────────────────► │  Server (MCP)             │
│  Gemini / Claude /   │   tools · resources ·        │  create_post, threads,    │
│  OpenAI / Ollama     │   prompts · elicitation      │  schedule, delete, history│
│  multi-server hub    │ ◄───────────────────────────── │  approval via elicitation │
└──────────────────────┘     "approve this post?"     └─────────────┬─────────────┘
         ▲                                                          │ X API v2
         │ also works with Claude Desktop, Claude Code, Cursor…     ▼
```

## Features

**Server** (`Server/`)
- **Transports:** Streamable HTTP (stateless, `POST /mcp`) and **stdio**, so it plugs into any MCP host. Replaces the deprecated HTTP+SSE transport used in v1.
- **Tools:** `create_post`, `create_thread`, `delete_post`, `schedule_post`, `list_scheduled_posts`, `cancel_scheduled_post`, `get_post_history`. Each has a title, typed `outputSchema` / `structuredContent`, and annotations (`destructiveHint`, `openWorldHint`, …).
- **Human-in-the-loop:** uses **MCP elicitation** to show the user the exact text, let them edit it, and approve or decline before posting or deleting.
- **Resources:** `posts://history`, `posts://scheduled`, `posts://history/{id}`.
- **Prompts:** `draft_post` (topic/article → post or thread), `video_script_to_posts` (short-video script → hook post + thread).
- **Post memory:** history is stored locally; exact duplicates are blocked and the agent can read recent posts to keep a consistent voice.
- **Scheduler:** queued posts are published by a background worker.
- **Safety:** proper error results (`isError`) with readable X API messages, 280-char validation, bearer-token auth, DNS-rebinding protection, and a refusal to bind publicly without a token. **Dry-run mode** by default, so nothing is posted until you set your keys.

**Client** (`Client/`)
- **Any model:** `LLM_PROVIDER=gemini | anthropic | openai | ollama | vllm`.
- **Multi-server:** connect to several MCP servers at once (`mcp.config.json`); clashing tool names are namespaced.
- **Proper agent loop:** handles parallel tool calls, sends real function responses, feeds tool errors back to the model, and stops at `MAX_AGENT_STEPS`.
- **Elicitation in the terminal:** approval forms from the server are rendered as questions.
- **Commands:** `/tools`, `/prompts`, `/prompt <name> key=value`, `/reset`, `/exit`.

## Quick start

Requires Node.js 20+.

### 1. Server

```bash
cd Server
cp .env.example .env        # leave the TWITTER_* keys empty for dry-run mode
npm install
npm run build
npm start                   # http://127.0.0.1:3000/mcp
```

To post for real, create an app at the [X developer portal](https://developer.x.com/en/portal/dashboard) with **Read and write** permission, fill in the four `TWITTER_*` keys and set `DRY_RUN=false`.

### 2. Client

```bash
cd Client
cp .env.example .env        # set LLM_PROVIDER and its API key
npm install
npm run build
npm start
```

```
You: write a post announcing that Agent-MCP v2 supports elicitation
→ get_post_history({"limit":5})
→ create_post({"text":"Agent-MCP v2 is out: ..."})

── social needs your input ──
Publish this post on X
Approve: Publish this post on X? [y/N] y
Post text (edit before approving if you like)
[Enter keeps: Agent-MCP v2 is out: ...]
>
✓ create_post: Posted: https://x.com/i/web/status/...
```

Run a local model instead: `LLM_PROVIDER=ollama LLM_MODEL=qwen3:8b npm start`.

### 3. Use it from Claude Desktop / Claude Code / Cursor (stdio)

```json
{
  "mcpServers": {
    "social": {
      "command": "node",
      "args": ["/absolute/path/to/Agent-MCP/Server/dist/index.js", "--stdio"],
      "env": { "DRY_RUN": "true" }
    }
  }
}
```

Claude Code: `claude mcp add social -- node /absolute/path/to/Server/dist/index.js --stdio`

Debug with the MCP Inspector: `cd Server && npm run inspect`.

### Docker

```bash
cd Server
docker build -t agent-mcp-server .
docker run -p 3000:3000 --env-file .env -e MCP_AUTH_TOKEN=change-me -v agent-mcp-data:/data agent-mcp-server
```

## Configuration

| Server variable | Default | Purpose |
|---|---|---|
| `TWITTER_API_KEY`, `TWITTER_API_SECRET`, `TWITTER_ACCESS_TOKEN`, `TWITTER_ACCESS_TOKEN_SECRET` | empty | X API credentials |
| `DRY_RUN` | `true` without keys | Never call X |
| `REQUIRE_APPROVAL` | `true` | Ask for approval via elicitation |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | HTTP bind address |
| `MCP_AUTH_TOKEN` | empty | Bearer token for `/mcp` (required off localhost) |
| `ALLOWED_HOSTS` | | Allowed `Host` headers when public |
| `DATA_FILE` | `./data/store.json` | History + schedule (empty = memory only) |

| Client variable | Default | Purpose |
|---|---|---|
| `LLM_PROVIDER` | `gemini` | `gemini`, `anthropic`, `openai`, `ollama`, `vllm` |
| `LLM_MODEL` | per provider | e.g. `gemini-flash-latest`, `claude-sonnet-5-5`, `qwen3:8b` |
| `GEMINI_API_KEY` / `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | | Provider key |
| `OPENAI_BASE_URL` | | Any OpenAI-compatible server |
| `MCP_CONFIG` | `mcp.config.json` | Multi-server config (see `mcp.config.example.json`) |
| `MCP_SERVER_URL` / `MCP_AUTH_TOKEN` | `http://localhost:3000/mcp` | Used when there is no config file |
| `MAX_AGENT_STEPS` | `8` | Tool-call rounds per message |

## Development

```bash
cd Server && npm test      # in-memory + real HTTP tests, incl. elicitation and auth
cd Client && npm test      # agent loop against the real server over stdio, with a scripted fake LLM
```

## Project structure

```
Server/src/
  index.ts       entry: --http (default) or --stdio
  server.ts      tools, resources, prompts, elicitation
  http.ts        Streamable HTTP + bearer auth
  social.ts      X client + dry-run client (add Bluesky/LinkedIn here)
  store.ts       post history + schedule queue (JSON file)
  scheduler.ts   publishes due posts
Client/src/
  index.ts       terminal UI + elicitation forms
  agent.ts       bounded agent loop
  hub.ts         multi-server MCP client
  providers/     gemini.ts, anthropic.ts, openai.ts
```

## Roadmap

- Image/video upload for posts
- Bluesky and LinkedIn behind the same `SocialClient` interface
- Read mentions and basic analytics
- OAuth 2.1 for the HTTP endpoint instead of a static token

## Security note

Never commit `.env` files: copy `.env.example` and keep real keys local. `.gitignore` already excludes them.
