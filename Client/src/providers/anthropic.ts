import Anthropic from "@anthropic-ai/sdk";
import type { LlmProvider, Message, ModelReply, ToolDef } from "../types.js";

type AnthropicMessage = Anthropic.MessageParam;

export class AnthropicProvider implements LlmProvider {
  readonly name = "anthropic";
  private client: Anthropic;

  constructor(apiKey: string, readonly model: string, private readonly maxTokens = 4096) {
    this.client = new Anthropic({ apiKey });
  }

  private toMessages(messages: Message[]): AnthropicMessage[] {
    return messages.map((m): AnthropicMessage => {
      if (m.role === "user") return { role: "user", content: m.text };
      if (m.role === "assistant") {
        if (m.provider === this.name && m.raw) return { role: "assistant", content: m.raw as Anthropic.ContentBlockParam[] };
        const content: Anthropic.ContentBlockParam[] = [];
        if (m.text) content.push({ type: "text", text: m.text });
        for (const c of m.toolCalls) content.push({ type: "tool_use", id: c.id, name: c.name, input: c.args });
        return { role: "assistant", content };
      }
      return {
        role: "user",
        content: m.results.map((r) => ({
          type: "tool_result" as const,
          tool_use_id: r.id,
          content: r.content,
          is_error: r.isError,
        })),
      };
    });
  }

  async generate({ system, messages, tools }: { system: string; messages: Message[]; tools: ToolDef[] }): Promise<ModelReply> {
    const res = await this.client.messages.create({
      model: this.model,
      max_tokens: this.maxTokens,
      system,
      messages: this.toMessages(messages),
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
      })),
    });

    const text = res.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    const toolCalls = res.content
      .filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")
      .map((b) => ({ id: b.id, name: b.name, args: (b.input ?? {}) as Record<string, unknown> }));

    return { text: text || undefined, toolCalls, raw: res.content };
  }
}
