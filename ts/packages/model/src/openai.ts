import { extractDomain, sanitizeSearchUrl, sanitizeUrlsInText, type WebSearchMode, type WebSearchResultItem } from "../../tools/src/webfetch.ts";
import type { ChatMessage, LLMCompleteOptions, LLMProvider, LLMResponse, LLMUsage, NativeCitationItem, NativeWebSearchCall, OpenAIApiMode, ToolCall, ToolDef } from "./types.ts";

function normalizeApiMode(raw?: string): OpenAIApiMode {
  const v = (raw ?? "auto").trim().toLowerCase();
  if (v === "responses" || v === "chat" || v === "auto") return v;
  return "auto";
}

function shouldUseResponsesApi(model: string, mode: OpenAIApiMode): boolean {
  if (mode === "responses") return true;
  if (mode === "chat") return false;
  return /^(gpt-[56]|o[1-9])/i.test(model.trim());
}

interface ResponsesOutputAnnotation {
  type?: string;
  url?: string;
  title?: string;
  start_index?: number;
  end_index?: number;
}

interface ResponsesOutputContentPart {
  type?: string;
  text?: string;
  annotations?: ResponsesOutputAnnotation[];
}

interface ResponsesOutputItem extends Record<string, unknown> {
  type?: string;
  id?: string;
  status?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  role?: string;
  content?: ResponsesOutputContentPart[] | string;
  action?: {
    type?: string;
    query?: string;
    url?: string;
    sources?: Array<{ url?: string; title?: string }>;
  };
}

function reportedUsage(input?: number, output?: number, total?: number): LLMUsage | undefined {
  if (input === undefined || output === undefined) return undefined;
  const sum = total === undefined ? input + output : total;
  if (![input, output, sum].every(n => Number.isSafeInteger(n) && n >= 0)) return undefined;
  return { input_tokens: input, output_tokens: output, total_tokens: sum };
}

interface ResponsesApiPayload {
  id?: string;
  output?: ResponsesOutputItem[];
  output_text?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
}

/**
 * OpenAI-compatible provider supporting both:
 * - OpenAI Responses API (POST ${OPENAI_BASE_URL}/responses) — auto-selected for gpt-6*, gpt-5*, o1..o9* or OPENAI_API_MODE=responses
 * - OpenAI Chat Completions API (POST ${OPENAI_BASE_URL}/chat/completions) — for chat-only models/gateways or OPENAI_API_MODE=chat
 */
export class OpenAICompatibleProvider implements LLMProvider {
  public readonly name = "openai";
  public readonly model: string;
  public readonly apiMode: "responses" | "chat";
  private readonly configuredMode: OpenAIApiMode;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private nativeWebSearchDisabled = false;

  constructor(opts?: { apiKey?: string; baseUrl?: string; model?: string; apiMode?: OpenAIApiMode }) {
    this.apiKey = opts?.apiKey ?? process.env.OPENAI_API_KEY ?? "";
    this.baseUrl = (opts?.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.model = opts?.model ?? process.env.OPENAI_MODEL ?? "gpt-4o-mini";
    this.configuredMode = normalizeApiMode(opts?.apiMode ?? process.env.OPENAI_API_MODE);
    this.apiMode = shouldUseResponsesApi(this.model, this.configuredMode) ? "responses" : "chat";
    if (!this.apiKey) {
      throw new Error("OPENAI_API_KEY is required for OpenAICompatibleProvider");
    }
  }

  supportsNativeWebSearch(): boolean {
    return this.apiMode === "responses" && !this.nativeWebSearchDisabled;
  }

  getWebSearchMode(): WebSearchMode {
    return this.supportsNativeWebSearch() ? "openai_responses_native" : "browser_fallback";
  }

  async complete(messages: ChatMessage[], tools: ToolDef[], opts?: LLMCompleteOptions): Promise<LLMResponse> {
    if (this.apiMode === "responses") {
      return this.completeViaResponses(messages, tools, opts);
    }
    return this.completeViaChat(messages, tools, opts?.signal);
  }

  private async fetchWithRetry(url: string, body: string, apiLabel: string, signal?: AbortSignal): Promise<Response> {
    const maxAttempts = 3;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal?.aborted) {
        throw new Error("Request aborted");
      }
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
          },
          body,
          signal,
        });
        if (res.ok) return res;
        const retryableStatus = res.status === 429 || res.status >= 500;
        if (retryableStatus && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, attempt * 500));
          continue;
        }
        const errText = await res.text();
        throw new Error(`${apiLabel} ${res.status}: ${errText}`);
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        const isApiHttpErr = msg.startsWith(`${apiLabel} `);
        if (isApiHttpErr || attempt >= maxAttempts) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, attempt * 500));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private async completeViaResponses(
    messages: ChatMessage[],
    tools: ToolDef[],
    opts?: LLMCompleteOptions,
  ): Promise<LLMResponse> {
    const signal = opts?.signal;
    const reasoningEffort = opts?.reasoningEffort;
    const useNativeWebSearch = Boolean(opts?.enableNativeWebSearch && this.supportsNativeWebSearch());
    // Collect all tool_call_ids that have a matching tool output so we never send orphaned calls/outputs.
    const availableToolOutputIds = new Set<string>();
    for (const m of messages) {
      if (m.role === "tool" && m.tool_call_id) {
        availableToolOutputIds.add(m.tool_call_id);
      }
    }

    const leadingSystemParts: string[] = [];
    const input: Record<string, unknown>[] = [];
    const emittedCallIds = new Set<string>();
    let seenNonSystem = false;

    for (const m of messages) {
      if (m.role === "system") {
        if (!seenNonSystem) {
          if (m.content) leadingSystemParts.push(m.content);
        } else if (m.content) {
          input.push({ type: "message", role: "developer", content: m.content });
        }
        continue;
      }
      seenNonSystem = true;

      if (m.role === "user") {
        input.push({ type: "message", role: "user", content: m.content });
        continue;
      }

      if (m.role === "assistant") {
        if (m.raw_output_items && m.raw_output_items.length > 0) {
          for (const rawItem of m.raw_output_items) {
            if (rawItem.type === "function_call") {
              const callId = String(rawItem.call_id ?? rawItem.id ?? "");
              if (!callId || !availableToolOutputIds.has(callId)) continue;
              emittedCallIds.add(callId);
            }
            input.push(rawItem);
          }
        } else {
          if (m.content) {
            input.push({ type: "message", role: "assistant", content: m.content });
          }
          if (m.tool_calls && m.tool_calls.length > 0) {
            for (const tc of m.tool_calls) {
              if (!availableToolOutputIds.has(tc.id)) continue;
              emittedCallIds.add(tc.id);
              input.push({
                type: "function_call",
                call_id: tc.id,
                name: tc.name,
                arguments: JSON.stringify(tc.arguments),
              });
            }
          }
        }
        continue;
      }

      if (m.role === "tool") {
        const callId = m.tool_call_id ?? "";
        if (!callId || !emittedCallIds.has(callId)) continue;
        input.push({
          type: "function_call_output",
          call_id: callId,
          output: m.content,
        });
      }
    }

    const instructions = leadingSystemParts.join("\n\n").trim();
    const responsesTools: Record<string, unknown>[] = tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
    if (useNativeWebSearch) {
      responsesTools.push({ type: "web_search" });
    }

    const buildPayload = (includeReasoning: boolean, includeSources: boolean): Record<string, unknown> => ({
      model: this.model,
      ...(instructions ? { instructions } : {}),
      input,
      ...(responsesTools.length > 0 ? { tools: responsesTools, tool_choice: "auto" } : {}),
      ...(includeReasoning && reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
      ...(includeSources && useNativeWebSearch ? { include: ["web_search_call.action.sources"] } : {}),
    });

    let res: Response;
    try {
      res = await this.fetchWithRetry(
        `${this.baseUrl}/responses`,
        JSON.stringify(buildPayload(true, true)),
        "OpenAI Responses API",
        signal,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (useNativeWebSearch && /400.*(?:web_search|unsupported.*tool|unknown.*tool|invalid.*tool.*type)/i.test(msg)) {
        // Endpoint does not support OpenAI built-in web_search -> disable & signal worker to fall back to Cloud Browser!
        this.nativeWebSearchDisabled = true;
        return {
          content: "",
          tool_calls: [],
          provider: this.name,
          model: this.model,
          api_mode: "responses",
          native_web_search_unsupported: true,
        };
      }
      if (/400.*(?:reasoning|include|unsupported|unknown_parameter)/i.test(msg)) {
        const dropReasoning = /reasoning/i.test(msg);
        const dropInclude = /include/i.test(msg);
        res = await this.fetchWithRetry(
          `${this.baseUrl}/responses`,
          JSON.stringify(buildPayload(!dropReasoning, !dropInclude)),
          "OpenAI Responses API",
          signal,
        );
      } else {
        throw err;
      }
    }

    const data = (await res.json()) as ResponsesApiPayload;
    const outputItems = Array.isArray(data.output) ? data.output : [];
    const toolCalls: ToolCall[] = [];
    const textParts: string[] = [];
    const nativeWebSearchCalls: NativeWebSearchCall[] = [];
    const citations: NativeCitationItem[] = [];
    const seenCitationKeys = new Set<string>();

    for (const item of outputItems) {
      if (item.type === "web_search_call") {
        const action = item.action ?? {};
        const rawSources = Array.isArray(action.sources) ? action.sources : [];
        const sanitizedSources: WebSearchResultItem[] = [];
        const seenSrc = new Set<string>();
        for (const s of rawSources) {
          if (!s?.url || !/^https?:\/\//i.test(s.url)) continue;
          const cleanUrl = sanitizeSearchUrl(s.url);
          const key = cleanUrl.toLowerCase();
          if (seenSrc.has(key)) continue;
          seenSrc.add(key);
          const dom = extractDomain(cleanUrl);
          sanitizedSources.push({
            title: s.title?.trim() || dom || cleanUrl,
            url: cleanUrl,
            domain: dom,
            snippet: "",
          });
        }
        nativeWebSearchCalls.push({
          id: String(item.id ?? `ws_${nativeWebSearchCalls.length + 1}`),
          status: String(item.status ?? "completed"),
          action_type: String(action.type ?? "search"),
          ...(action.query ? { query: String(action.query) } : {}),
          ...(action.url ? { url: sanitizeSearchUrl(String(action.url)) } : {}),
          sources: sanitizedSources,
        });
      } else if (item.type === "function_call") {
        const callId = String(item.call_id ?? item.id ?? `call_${toolCalls.length + 1}`);
        const name = String(item.name ?? "");
        let args: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(typeof item.arguments === "string" && item.arguments.trim() ? item.arguments : "{}");
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            args = parsed as Record<string, unknown>;
          }
        } catch {}
        if (name) {
          toolCalls.push({ id: callId, name, arguments: args });
        }
      } else if (item.type === "message") {
        if (typeof item.content === "string") {
          textParts.push(sanitizeUrlsInText(item.content));
        } else if (Array.isArray(item.content)) {
          for (const part of item.content) {
            if ((part.type === "output_text" || part.type === "text") && typeof part.text === "string") {
              textParts.push(sanitizeUrlsInText(part.text));
              for (const ann of part.annotations ?? []) {
                if (ann.type === "url_citation" && ann.url && /^https?:\/\//i.test(ann.url)) {
                  const cleanUrl = sanitizeSearchUrl(ann.url);
                  const key = cleanUrl.toLowerCase();
                  const snippetCtx =
                    typeof ann.start_index === "number"
                      ? sanitizeUrlsInText(
                          part.text
                            .slice(
                              Math.max(0, ann.start_index - 140),
                              Math.min(part.text.length, (ann.end_index ?? ann.start_index) + 140),
                            )
                            .replace(/\s+/g, " ")
                            .trim(),
                        )
                      : "";
                  if (!seenCitationKeys.has(key)) {
                    seenCitationKeys.add(key);
                    const dom = extractDomain(cleanUrl);
                    citations.push({
                      title: ann.title?.trim() || dom || cleanUrl,
                      url: cleanUrl,
                      domain: dom,
                      snippet: snippetCtx,
                      start_index: ann.start_index,
                      end_index: ann.end_index,
                    });
                  }
                }
              }
            }
          }
        }
      }
    }

    const content =
      textParts.join("\n").trim() ||
      (typeof data.output_text === "string" ? sanitizeUrlsInText(data.output_text) : "");
    const usage = reportedUsage(data.usage?.input_tokens, data.usage?.output_tokens, data.usage?.total_tokens);

    return {
      content,
      tool_calls: toolCalls,
      provider: this.name,
      model: this.model,
      api_mode: "responses",
      response_id: data.id,
      usage,
      raw_output_items: outputItems,
      ...(nativeWebSearchCalls.length > 0 ? { native_web_search_calls: nativeWebSearchCalls } : {}),
      ...(citations.length > 0 ? { citations } : {}),
    };
  }

  private async completeViaChat(messages: ChatMessage[], tools: ToolDef[], signal?: AbortSignal): Promise<LLMResponse> {
    const availableToolOutputIds = new Set<string>();
    for (const m of messages) {
      if (m.role === "tool" && m.tool_call_id) {
        availableToolOutputIds.add(m.tool_call_id);
      }
    }

    const emittedCallIds = new Set<string>();
    const serializedMessages: Record<string, unknown>[] = [];
    for (const m of messages) {
      if (m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0) {
        const pairedCalls = m.tool_calls.filter((tc) => availableToolOutputIds.has(tc.id));
        for (const tc of pairedCalls) emittedCallIds.add(tc.id);
        if (pairedCalls.length > 0) {
          serializedMessages.push({
            role: "assistant",
            content: m.content || null,
            tool_calls: pairedCalls.map((tc) => ({
              id: tc.id,
              type: "function",
              function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
            })),
          });
        } else if (m.content) {
          serializedMessages.push({ role: "assistant", content: m.content });
        }
        continue;
      }
      if (m.role === "tool") {
        if (!m.tool_call_id || !emittedCallIds.has(m.tool_call_id)) continue;
        serializedMessages.push({ role: "tool", tool_call_id: m.tool_call_id, content: m.content });
        continue;
      }
      serializedMessages.push({ role: m.role, content: m.content });
    }

    const payload: Record<string, unknown> = {
      model: this.model,
      messages: serializedMessages,
      ...(tools.length > 0
        ? {
            tools: tools.map((t) => ({
              type: "function",
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
            tool_choice: "auto",
          }
        : {}),
    };

    const res = await this.fetchWithRetry(
      `${this.baseUrl}/chat/completions`,
      JSON.stringify(payload),
      "OpenAI Chat API",
      signal,
    );
    const data = (await res.json()) as {
      id?: string;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
        };
      }>;
    };
    const msg = data.choices?.[0]?.message;
    const toolCalls: ToolCall[] = (msg?.tool_calls ?? []).map((tc) => {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
      } catch {}
      return { id: tc.id, name: tc.function.name, arguments: args };
    });
    const usage = reportedUsage(data.usage?.prompt_tokens, data.usage?.completion_tokens, data.usage?.total_tokens);
    return {
      content: msg?.content ?? "",
      tool_calls: toolCalls,
      provider: this.name,
      model: this.model,
      api_mode: "chat",
      response_id: data.id,
      usage,
    };
  }
}
