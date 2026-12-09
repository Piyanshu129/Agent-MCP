import { GoogleGenAI, type Content, type Part } from "@google/genai";
import type { LlmProvider, Message, ModelReply, ToolDef } from "../types.js";

export class GeminiProvider implements LlmProvider {
  readonly name = "gemini";
  private ai: GoogleGenAI;

  constructor(apiKey: string, readonly model: string) {
    this.ai = new GoogleGenAI({ apiKey });
  }

  private toContents(messages: Message[]): Content[] {
    return messages.map((m): Content => {
      if (m.role === "user") return { role: "user", parts: [{ text: m.text }] };
      if (m.role === "assistant") {
        // Replay Gemini's own content so thought signatures survive between steps.
        if (m.provider === this.name && m.raw) return m.raw as Content;
        const parts: Part[] = [];
        if (m.text) parts.push({ text: m.text });
        for (const c of m.toolCalls) parts.push({ functionCall: { id: c.id, name: c.name, args: c.args } });
        return { role: "model", parts };
      }
      // Tool results go back as functionResponse parts (not as plain text, as the old client did).
      return {
        role: "user",
        parts: m.results.map((r) => ({
          functionResponse: {
            id: r.id,
            name: r.name,
            response: r.isError ? { error: r.content } : { output: r.content },
          },
        })),
      };
    });
  }

  async generate({ system, messages, tools }: { system: string; messages: Message[]; tools: ToolDef[] }): Promise<ModelReply> {
    const res = await this.ai.models.generateContent({
      model: this.model,
      contents: this.toContents(messages),
      config: {
        systemInstruction: system,
        tools: tools.length
          ? [
              {
                functionDeclarations: tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parametersJsonSchema: t.inputSchema,
                })),
              },
            ]
          : undefined,
      },
    });

    // Read every part, not just parts[0]: the model may return text plus several calls at once.
    const calls = res.functionCalls ?? [];
    return {
      text: res.text,
      toolCalls: calls.map((c, i) => ({
        id: c.id ?? `call_${Date.now()}_${i}`,
        name: c.name ?? "",
        args: (c.args ?? {}) as Record<string, unknown>,
      })),
      raw: res.candidates?.[0]?.content,
    };
  }
}
