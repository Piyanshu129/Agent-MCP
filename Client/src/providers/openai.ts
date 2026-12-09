import OpenAI from "openai";
import type { LlmProvider, Message, ModelReply, ToolDef } from "../types.js";

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

/**
 * OpenAI Chat Completions. Also covers any OpenAI-compatible server via OPENAI_BASE_URL:
 * Ollama (http://localhost:11434/v1), vLLM, LM Studio, OpenRouter... e.g. a local Qwen model.
 */
export class OpenAIProvider implements LlmProvider {
  readonly name = "openai";
  private client: OpenAI;

  constructor(apiKey: string, readonly model: string, baseURL?: string) {
    this.client = new OpenAI({ apiKey: apiKey || "not-needed", baseURL });
  }

  private toMessages(system: string, messages: Message[]): ChatMessage[] {
    const out: ChatMessage[] = [{ role: "system", content: system }];
    for (const m of messages) {
      if (m.role === "user") out.push({ role: "user", content: m.text });
      else if (m.role === "assistant") {
        out.push({
          role: "assistant",
          content: m.text ?? null,
          tool_calls: m.toolCalls.length
            ? m.toolCalls.map((c) => ({
                id: c.id,
                type: "function" as const,
                function: { name: c.name, arguments: JSON.stringify(c.args) },
              }))
            : undefined,
        });
      } else {
        for (const r of m.results) {
          out.push({ role: "tool", tool_call_id: r.id, content: r.isError ? `ERROR: ${r.content}` : r.content });
        }
      }
    }
    return out;
  }

  async generate({ system, messages, tools }: { system: string; messages: Message[]; tools: ToolDef[] }): Promise<ModelReply> {
    const res = await this.client.chat.completions.create({
      model: this.model,
      messages: this.toMessages(system, messages),
      tools: tools.length
        ? tools.map((t) => ({
            type: "function" as const,
            function: { name: t.name, description: t.description, parameters: t.inputSchema },
          }))
        : undefined,
    });

    const msg = res.choices[0]?.message;
    const toolCalls = (msg?.tool_calls ?? [])
      .filter((c) => c.type === "function")
      .map((c) => {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(c.function.arguments || "{}");
        } catch {
          args = { _unparsed: c.function.arguments };
        }
        return { id: c.id, name: c.function.name, args };
      });
    return { text: msg?.content ?? undefined, toolCalls };
  }
}
