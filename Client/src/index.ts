#!/usr/bin/env node
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import type { ElicitRequest, ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { createProvider, loadMcpConfig, MAX_STEPS } from "./config.js";
import { McpHub } from "./hub.js";
import { runTurn } from "./agent.js";
import type { Message } from "./types.js";

const rl = readline.createInterface({ input, output, terminal: input.isTTY });

// Queue lines ourselves so nothing is lost when input is piped (e.g. `cat script.txt | npm start`).
const pending: string[] = [];
const waiters: ((line: string | null) => void)[] = [];
let inputClosed = false;
rl.on("line", (line) => (waiters.length ? waiters.shift()!(line) : pending.push(line)));
rl.on("close", () => {
  inputClosed = true;
  while (waiters.length) waiters.shift()!(null);
});

/** Shows a prompt and waits for one line. Returns null when input has ended. */
function readLine(prompt: string): Promise<string | null> {
  output.write(prompt);
  if (pending.length) {
    const line = pending.shift()!;
    if (!input.isTTY) output.write(`${line}\n`);
    return Promise.resolve(line);
  }
  if (inputClosed) return Promise.resolve(null);
  return new Promise((resolve) => waiters.push(resolve));
}

async function question(prompt: string): Promise<string> {
  const line = await readLine(prompt);
  if (line === null) throw new Error("input closed");
  return line;
}

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;

type FieldSchema = { type?: string; title?: string; description?: string; default?: unknown; enum?: string[] };

/** Renders an MCP elicitation form in the terminal. Type "cancel" at any question to cancel. */
async function askInTerminal(server: string, params: ElicitRequest["params"]): Promise<ElicitResult> {
  try {
    return await renderForm(server, params);
  } catch {
    return { action: "cancel" }; // input ended mid-form
  }
}

async function renderForm(server: string, params: ElicitRequest["params"]): Promise<ElicitResult> {
  console.log(`\n${bold(`── ${server} needs your input ──`)}\n${params.message}\n`);
  if (params.mode === "url") {
    console.log(`Open this link to continue: ${params.url}`);
    const a = (await question("Done? (y/n) ")).trim().toLowerCase();
    return { action: a.startsWith("y") ? "accept" : "decline" };
  }

  const props = (params.requestedSchema?.properties ?? {}) as Record<string, FieldSchema>;
  const content: Record<string, string | number | boolean> = {};
  for (const [key, field] of Object.entries(props)) {
    const label = field.title ?? key;
    let answer: string;
    if (field.type === "boolean") {
      const def = field.default === true;
      answer = (await question(`${label} ${def ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
      if (answer === "cancel") return { action: "cancel" };
      content[key] = answer ? answer.startsWith("y") : def;
      continue;
    }
    const def = field.default !== undefined ? String(field.default) : "";
    const hint = field.enum ? ` (${field.enum.join("/")})` : "";
    answer = await question(`${label}${hint}${def ? `\n${dim(`[Enter keeps: ${def}]`)}\n> ` : ": "}`);
    if (answer.trim().toLowerCase() === "cancel") return { action: "cancel" };
    const value = answer.trim() ? answer : def;
    if (!value) continue;
    content[key] = field.type === "number" || field.type === "integer" ? Number(value) : value;
  }
  return { action: "accept", content };
}

function parseArgs(parts: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (const p of parts) {
    const i = p.indexOf("=");
    if (i > 0) args[p.slice(0, i)] = p.slice(i + 1);
  }
  return args;
}

const HELP = `Commands:
  /tools                     list tools from all servers
  /prompts                   list server prompts
  /prompt <name> k=v ...     run a server prompt, e.g. /prompt draft_post source="MCP turned two" format=thread
  /reset                     clear the conversation
  /exit                      quit`;

async function main() {
  const llm = createProvider();
  const hub = new McpHub(askInTerminal);
  await hub.connect(await loadMcpConfig());
  console.log(dim(`model: ${llm.name}/${llm.model} · ${hub.tools.length} tools · /help for commands`));

  const history: Message[] = [];

  const ask = async (text: string) => {
    history.push({ role: "user", text });
    try {
      const answer = await runTurn(llm, hub, history, MAX_STEPS, {
        onToolCall: (c) => console.log(dim(`→ ${c.name}(${JSON.stringify(c.args)})`)),
        onToolResult: (r) => console.log(dim(`${r.isError ? "✗" : "✓"} ${r.name}: ${r.content.split("\n")[0].slice(0, 160)}`)),
      });
      console.log(`\n${bold("AI:")} ${answer}\n`);
    } catch (err) {
      // Drop the failed turn so the history stays valid for the next request.
      while (history.length && history[history.length - 1].role !== "user") history.pop();
      history.pop();
      console.error(`\nModel error: ${err instanceof Error ? err.message : err}\n`);
    }
  };

  const quit = async () => {
    rl.close();
    await hub.close();
    process.exit(0);
  };

  while (true) {
    const raw = await readLine(`${bold("You:")} `);
    if (raw === null) return quit();
    const line = raw.trim();
    if (!line) continue;
    if (!line.startsWith("/")) {
      await ask(line);
      continue;
    }

    const [cmd, ...rest] = line.match(/(?:[^\s"]+|"[^"]*")+/g)!.map((s) => s.replace(/(^|=)"|"$/g, "$1"));
    switch (cmd) {
      case "/exit":
      case "/quit":
        return quit();
      case "/help":
        console.log(HELP);
        break;
      case "/reset":
        history.length = 0;
        console.log("Conversation cleared.");
        break;
      case "/tools":
        for (const t of hub.tools) console.log(`• ${bold(t.name)}: ${t.description}`);
        break;
      case "/prompts":
        for (const p of await hub.listPrompts()) console.log(`• ${bold(p.name)} (${p.args.join(", ")}): ${p.description ?? ""}`);
        break;
      case "/prompt":
        try {
          const [name, ...kv] = rest;
          if (!name) throw new Error("Usage: /prompt <name> key=value ...");
          await ask(await hub.getPromptText(name, parseArgs(kv)));
        } catch (err) {
          console.error(err instanceof Error ? err.message : err);
        }
        break;
      default:
        console.log(`Unknown command ${cmd}. ${HELP}`);
    }
  }
}

main().catch((err) => {
  console.error(`Fatal: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
