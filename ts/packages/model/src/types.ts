import type { WebSearchMode, WebSearchResultItem } from "../../tools/src/webfetch.ts";

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LLMUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export type OpenAIApiMode = "auto" | "responses" | "chat";

export interface NativeWebSearchCall {
  id: string;
  status: string;
  action_type: "search" | "open_page" | "find_in_page" | string;
  query?: string;
  url?: string;
  sources: WebSearchResultItem[];
}

export interface NativeCitationItem {
  title: string;
  url: string;
  domain: string;
  snippet: string;
  start_index?: number;
  end_index?: number;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
  name?: string;
  /** Raw Responses API output items (reasoning, message, function_call) preserved for lossless multi-turn replay. */
  raw_output_items?: Record<string, unknown>[];
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LLMResponse {
  content: string;
  tool_calls: ToolCall[];
  provider: string;
  model: string;
  api_mode?: "responses" | "chat" | "mock";
  response_id?: string;
  usage?: LLMUsage;
  raw_output_items?: Record<string, unknown>[];
  /** Native OpenAI Responses API built-in web_search_call items executed server-side. */
  native_web_search_calls?: NativeWebSearchCall[];
  /** Native OpenAI Responses API url_citation annotations parsed from message content. */
  citations?: NativeCitationItem[];
  /** Set true if the upstream Responses endpoint rejected { type: "web_search" } so caller falls back to browser. */
  native_web_search_unsupported?: boolean;
}

export interface LLMCompleteOptions {
  signal?: AbortSignal;
  reasoningEffort?: "low" | "medium" | "high";
  /** Enable OpenAI Responses API built-in { type: "web_search" } tool for this turn. */
  enableNativeWebSearch?: boolean;
}

export interface LLMProvider {
  readonly name: string;
  readonly model: string;
  readonly apiMode?: "responses" | "chat" | "mock";
  supportsNativeWebSearch(): boolean;
  getWebSearchMode(): WebSearchMode;
  complete(messages: ChatMessage[], tools: ToolDef[], opts?: LLMCompleteOptions): Promise<LLMResponse>;
}
