import { runAgentLoop, type AgentTool } from "../../agent-core/index.ts";
import { createAssistantMessageEventStream, type AssistantMessage, type JsonObject } from "../../agent-core/model/index.ts";
import type { ChatMessage, LLMProvider, LLMResponse, ToolCall, ToolDef } from "../../model/src/types.ts";

export type LoopProvider = Pick<LLMProvider, "name" | "model" | "apiMode" | "complete">;

interface TurnOptions {
  provider: LoopProvider;
  history: ChatMessage[];
  tools: ToolDef[];
  maxSteps: number;
  signal?: AbortSignal;
  preparePrompt: () => ChatMessage[];
  onResponse: (response: LLMResponse) => void;
  execute: (call: ToolCall) => Promise<{ content: string; ok: boolean }>;
  shouldStop: () => boolean;
}

// The PA transcript retains raw Responses items. Only the current turn's tool
// scheduling and validation belong to the core, never a lossy history round-trip.
export async function runLoop(opts: TurnOptions): Promise<string> {
  const { provider, history, signal } = opts;
  if (opts.maxSteps <= 0 || signal?.aborted) return "";
  let reply = "";
  let steps = 0;
  const tools: AgentTool[] = opts.tools.map(tool => ({
    ...tool,
    label: tool.name,
    async execute(id, args) {
      const result = await opts.execute({ id, name: tool.name, arguments: args as Record<string, unknown> });
      return { content: [{ type: "text", text: result.content }], details: undefined, isError: !result.ok };
    },
  }));

  await runAgentLoop(
    [],
    { messages: [], tools },
    {
      model: {
        id: provider.model, name: provider.model, provider: provider.name, api: provider.apiMode ?? "auto",
        baseUrl: "", reasoning: false, input: ["text"], contextWindow: 0, maxTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      convertToLlm: messages => messages,
      toolExecution: "sequential",
      beforeToolCall: async () => opts.shouldStop() ? { block: true, reason: "Human takeover requested" } : undefined,
      finishTurn: () => {
        if (++steps >= opts.maxSteps || signal?.aborted || opts.shouldStop()) return { action: "end" };
      },
    },
    event => {
      if (event.type !== "message_end" || event.message.role !== "toolResult") return;
      const result = event.message;
      history.push({
        role: "tool",
        name: result.toolName,
        tool_call_id: result.toolCallId,
        content: result.content.map(part => part.type === "text" ? part.text : "").join("\n"),
      });
    },
    signal,
    async () => {
      signal?.throwIfAborted();
      const response = await provider.complete(opts.preparePrompt(), opts.tools, { signal, reasoningEffort: "low" });
      signal?.throwIfAborted();
      opts.onResponse(response);
      const { content, tool_calls, raw_output_items, usage } = response;
      if (!tool_calls.length) reply = content;
      history.push({
        role: "assistant", content,
        ...(tool_calls.length ? { tool_calls } : {}),
        ...(raw_output_items ? { raw_output_items } : {}),
      });
      const reason = tool_calls.length ? "toolUse" : "stop";
      const message: AssistantMessage = {
        role: "assistant", api: response.api_mode ?? "auto", model: response.model, provider: response.provider,
        responseId: response.response_id,
        timestamp: Date.now(),
        content: [
          { type: "text", text: content },
          ...tool_calls.map(call => ({ ...call, arguments: call.arguments as JsonObject, type: "toolCall" as const })),
        ],
        usage: {
          input: usage?.input_tokens ?? 0, output: usage?.output_tokens ?? 0, totalTokens: usage?.total_tokens ?? 0,
          cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: reason,
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason, message });
      return stream;
    },
  );
  return reply;
}
