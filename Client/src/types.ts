/** Provider-neutral conversation types, so the agent loop doesn't care which LLM is behind it. */

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema for the arguments, straight from the MCP server. */
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  id: string;
  name: string;
  content: string;
  isError: boolean;
}

export type Message =
  | { role: "user"; text: string }
  /** `raw` keeps the provider's own message (e.g. Gemini thought signatures, Claude thinking blocks) for replay. */
  | { role: "assistant"; text?: string; toolCalls: ToolCall[]; raw?: unknown; provider?: string }
  | { role: "tool"; results: ToolResult[] };

export interface ModelReply {
  text?: string;
  toolCalls: ToolCall[];
  raw?: unknown;
}

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  generate(opts: { system: string; messages: Message[]; tools: ToolDef[] }): Promise<ModelReply>;
}
