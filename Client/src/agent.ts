import type { LlmProvider, Message, ToolCall, ToolDef, ToolResult } from "./types.js";

export interface AgentEvents {
  onToolCall?: (call: ToolCall) => void;
  onToolResult?: (result: ToolResult) => void;
}

export interface ToolExecutor {
  tools: ToolDef[];
  callTool(call: ToolCall): Promise<ToolResult>;
}

export const SYSTEM_PROMPT =
  "You are a helpful assistant with tools from MCP servers. " +
  "Before publishing anything public (posts, threads, deletions), show the user the exact text and get their OK. " +
  "If a tool returns an error, explain it briefly and suggest a fix instead of retrying blindly. " +
  `Today is ${new Date().toDateString()}.`;

/**
 * One user turn: call the model, run every tool call it asks for (in parallel), feed results back,
 * and repeat until it answers in text or hits maxSteps. An iterative loop with a hard limit,
 * replacing the old unbounded recursion.
 */
export async function runTurn(
  llm: LlmProvider,
  executor: ToolExecutor,
  history: Message[],
  maxSteps: number,
  events: AgentEvents = {},
  system = SYSTEM_PROMPT,
): Promise<string> {
  for (let step = 0; step < maxSteps; step++) {
    const reply = await llm.generate({ system, messages: history, tools: executor.tools });
    history.push({ role: "assistant", text: reply.text, toolCalls: reply.toolCalls, raw: reply.raw, provider: llm.name });

    if (!reply.toolCalls.length) return reply.text ?? "";

    reply.toolCalls.forEach((c) => events.onToolCall?.(c));
    const results = await Promise.all(reply.toolCalls.map((c) => executor.callTool(c)));
    results.forEach((r) => events.onToolResult?.(r));
    history.push({ role: "tool", results });
  }
  return `(Stopped after ${maxSteps} steps without a final answer. Raise MAX_AGENT_STEPS if this task needs more.)`;
}
