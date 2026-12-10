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
}

export interface LLMProvider {
  readonly name: string;
  readonly model: string;
  readonly apiMode?: "responses" | "chat" | "mock";
  complete(messages: ChatMessage[], tools: ToolDef[]): Promise<LLMResponse>;
}

export const AGENT_TOOLS: ToolDef[] = [
  {
    name: "shell_exec",
    description:
      "Run a bash shell command inside the user's isolated Linux microVM as unprivileged user 'agent' (default cwd: /home/agent/workspace). Returns JSON with stdout, stderr, and exit_code. Node.js (node) and standard Linux utilities are installed.",
    parameters: {
      type: "object",
      properties: {
        cmd: { type: "string", description: "Shell command to execute" },
        cwd: { type: "string", description: "Optional working directory inside the microVM" },
      },
      required: ["cmd"],
    },
  },
  {
    name: "read_file",
    description: "Read a UTF-8 file from the user's isolated microVM filesystem (e.g., /home/agent/workspace/sales.json).",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Absolute path inside the microVM" } },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Write or overwrite a UTF-8 file inside the user's microVM filesystem (parent directories are created automatically).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path inside the microVM" },
        content: { type: "string", description: "Full UTF-8 text content to write" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "list_files",
    description: "List files and directories inside the user's microVM.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Directory path inside the microVM" } },
      required: ["path"],
    },
  },
  {
    name: "create_space_preview",
    description:
      "Save an HTML artifact under /home/agent/spaces/<name>.html for live web preview. Provide a clean filename in 'name' (e.g., 'sales-dashboard') and a complete HTML document string in 'html'.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Space name (e.g., 'sales-dashboard')" },
        html: { type: "string", description: "Complete HTML document content" },
      },
      required: ["name", "html"],
    },
  },
  {
    name: "browser_navigate",
    description: "Navigate the user's isolated Browser Cell (real Chromium) to a URL through host cdp-proxy and wait for the page to load.",
    parameters: {
      type: "object",
      properties: { url: { type: "string", description: "Target HTTP/HTTPS URL" } },
      required: ["url"],
    },
  },
  {
    name: "browser_snapshot",
    description: "Inspect the active browser page. Returns JSON containing current url, title, visible body text, and AXTree node count.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "browser_click",
    description: "Click a DOM element matching a CSS selector on the active browser page.",
    parameters: {
      type: "object",
      properties: { selector: { type: "string", description: "CSS selector to click" } },
      required: ["selector"],
    },
  },
  {
    name: "browser_type",
    description: "Type text into an input element matching a CSS selector on the active browser page.",
    parameters: {
      type: "object",
      properties: {
        selector: { type: "string", description: "CSS selector of the input element" },
        text: { type: "string", description: "Text to enter" },
      },
      required: ["selector", "text"],
    },
  },
  {
    name: "request_human_takeover",
    description:
      "Pause Agent browser control and hand over live display/keyboard/mouse input to the human user whenever a page requires login credentials, SSO authentication, MFA/2FA, or CAPTCHA. Never guess passwords—call this immediately with a brief reason.",
    parameters: {
      type: "object",
      properties: { reason: { type: "string", description: "Short explanation of why human takeover is required" } },
      required: ["reason"],
    },
  },
  {
    name: "schedule_task",
    description:
      "Register a NEW future 7x24 scheduled background task in the host Control Plane that automatically wakes the microVM. Only call this when asked to schedule a future job—never call it when you are already executing a triggered cron/background job.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Schedule name" },
        prompt: { type: "string", description: "Instruction to run when triggered" },
        delay_ms: { type: "number", description: "Delay in milliseconds before triggering" },
      },
      required: ["name", "prompt", "delay_ms"],
    },
  },
];

/**
 * Deterministic multi-turn tool-calling MockLLMProvider for 100% offline reproducible
 * verification (verify_05, verify_06) and local UI walkthroughs without external API keys.
 */
export class MockLLMProvider implements LLMProvider {
  public readonly name = "mock";
  public readonly model = "mock-react-v1";
  public readonly apiMode = "mock" as const;

  async complete(messages: ChatMessage[], _tools: ToolDef[]): Promise<LLMResponse> {
    const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
    // Count how many tool calls have already executed in THIS turn (since the last user message)
    const lastUserIdx = messages.map((m) => m.role).lastIndexOf("user");
    const turnMessages = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : [];
    const toolResults = turnMessages.filter((m) => m.role === "tool");
    const step = toolResults.length;
    const mkCall = (name: string, args: Record<string, unknown>): ToolCall => ({
      id: `call_mock_${step + 1}_${name}`,
      name,
      arguments: args,
    });

    // Pattern 1: Data analysis + script + Markdown report + HTML Space preview (verify_05 turn 1)
    if (/analy[sz]|report|csv|sales|html.*preview|space/i.test(lastUser) && !/edit|append|update.*report|second/i.test(lastUser)) {
      if (step === 0) {
        return {
          provider: this.name,
          model: this.model,
          content: "Reading input dataset in /home/agent/workspace.",
          tool_calls: [mkCall("read_file", { path: "/home/agent/workspace/sales.json" })],
        };
      }
      if (step === 1) {
        const script = [
          'const fs = require("fs");',
          'const rows = JSON.parse(fs.readFileSync("/home/agent/workspace/sales.json", "utf8"));',
          'const total = rows.reduce((s, r) => s + Number(r.revenue || 0), 0);',
          'const top = rows.slice().sort((a, b) => b.revenue - a.revenue)[0];',
          'const summary = { count: rows.length, total_revenue: total, top_region: top?.region || "N/A", top_revenue: top?.revenue || 0 };',
          'fs.writeFileSync("/home/agent/workspace/analysis_summary.json", JSON.stringify(summary, null, 2));',
          'console.log(JSON.stringify(summary));',
        ].join("\n");
        return {
          provider: this.name,
          model: this.model,
          content: "Writing Node.js analysis script to /home/agent/workspace/analyze.js.",
          tool_calls: [mkCall("write_file", { path: "/home/agent/workspace/analyze.js", content: script })],
        };
      }
      if (step === 2) {
        return {
          provider: this.name,
          model: this.model,
          content: "Executing analysis script inside isolated microVM.",
          tool_calls: [mkCall("shell_exec", { cmd: "node /home/agent/workspace/analyze.js" })],
        };
      }
      if (step === 3) {
        let summary = { count: 0, total_revenue: 0, top_region: "N/A", top_revenue: 0 };
        try {
          const parsed = JSON.parse(toolResults[2].content) as { stdout?: string };
          summary = JSON.parse((parsed.stdout ?? "{}").trim());
        } catch {}
        const md = [
          "# Quarterly Sales Report",
          "",
          `- Records analyzed: **${summary.count}**`,
          `- Total revenue: **$${summary.total_revenue}**`,
          `- Top region: **${summary.top_region}** ($${summary.top_revenue})`,
          "",
        ].join("\n");
        return {
          provider: this.name,
          model: this.model,
          content: "Writing Markdown report to /home/agent/workspace/report.md.",
          tool_calls: [mkCall("write_file", { path: "/home/agent/workspace/report.md", content: md })],
        };
      }
      if (step === 4) {
        const html = [
          "<!doctype html><html><head><meta charset='utf-8'><title>Sales Space</title>",
          "<style>body{font-family:system-ui;background:#0f172a;color:#e2e8f0;padding:32px}.card{background:#1e293b;border-radius:12px;padding:24px;max-width:640px}</style>",
          "</head><body><div class='card'><h1>Quarterly Sales Space</h1>",
          "<p>Generated inside isolated microVM workspace.</p>",
          "<p id='report-status'>ANALYSIS_COMPLETE</p></div></body></html>",
        ].join("");
        return {
          provider: this.name,
          model: this.model,
          content: "Publishing HTML Space preview.",
          tool_calls: [mkCall("create_space_preview", { name: "sales-dashboard", html })],
        };
      }
      return {
        provider: this.name,
        model: this.model,
        content: "Completed analysis: wrote /home/agent/workspace/analyze.js, /home/agent/workspace/report.md, and published Space preview sales-dashboard.html.",
        tool_calls: [],
      };
    }

    // Pattern 3: Background 7x24 Cron wake task (verify_05 cron wake) — check before generic "append" edit
    if (/cron|background|scheduled|heartbeat/i.test(lastUser)) {
      if (step === 0) {
        return {
          provider: this.name,
          model: this.model,
          content: "Writing background cron execution log entry inside woken VM.",
          tool_calls: [
            mkCall("shell_exec", {
              cmd: "echo \"CRON_WAKE_OK ts=$(date -u +%Y-%m-%dT%H:%M:%SZ) host=$(hostname)\" >> /home/agent/workspace/cron_runs.log && tail -n 1 /home/agent/workspace/cron_runs.log",
            }),
          ],
        };
      }
      return {
        provider: this.name,
        model: this.model,
        content: `Background scheduled task completed: ${toolResults[0]?.content ?? "OK"}`,
        tool_calls: [],
      };
    }

    // Pattern 2: Second-turn edit on existing report (verify_05 turn 2)
    if (/edit|append|update.*report|executive note/i.test(lastUser)) {
      if (step === 0) {
        return {
          provider: this.name,
          model: this.model,
          content: "Reading existing /home/agent/workspace/report.md.",
          tool_calls: [mkCall("read_file", { path: "/home/agent/workspace/report.md" })],
        };
      }
      if (step === 1) {
        let existing = "";
        try {
          const parsed = JSON.parse(toolResults[0].content) as { content?: string };
          existing = parsed.content ?? "";
        } catch {
          existing = toolResults[0].content;
        }
        const updated = `${existing.trimEnd()}\n\n## Executive Note\nTURN_2_VERIFIED_CONTINUITY: Report updated cleanly in follow-up turn.\n`;
        return {
          provider: this.name,
          model: this.model,
          content: "Appending Executive Note to /home/agent/workspace/report.md.",
          tool_calls: [mkCall("write_file", { path: "/home/agent/workspace/report.md", content: updated })],
        };
      }
      return {
        provider: this.name,
        model: this.model,
        content: "Updated /home/agent/workspace/report.md with Executive Note (TURN_2_VERIFIED_CONTINUITY).",
        tool_calls: [],
      };
    }

    // Pattern 4: Browser task with Login/MFA Human Takeover (verify_06)
    const urlMatch = /https?:\/\/[^\s"'<>]+/.exec(lastUser);
    if (/browser|login|dashboard|takeover|mfa/i.test(lastUser)) {
      const hasTakeoverCompleted = turnMessages.some(
        (m) => m.role === "tool" && m.content.includes("HUMAN_TAKEOVER_COMPLETED"),
      );
      if (lastUser.includes("HUMAN_TAKEOVER_COMPLETED") || hasTakeoverCompleted) {
        if (step === 0) {
          return {
            provider: this.name,
            model: this.model,
            content: "Reading post-takeover browser snapshot to extract authenticated dashboard data.",
            tool_calls: [mkCall("browser_snapshot", {})],
          };
        }
        return {
          provider: this.name,
          model: this.model,
          content: `Human takeover complete. Authenticated dashboard snapshot: ${toolResults[0]?.content ?? ""}`,
          tool_calls: [],
        };
      }
      if (step === 0 && urlMatch) {
        return {
          provider: this.name,
          model: this.model,
          content: `Navigating isolated Browser Cell to ${urlMatch[0]}.`,
          tool_calls: [mkCall("browser_navigate", { url: urlMatch[0] })],
        };
      }
      if (step === 1) {
        return {
          provider: this.name,
          model: this.model,
          content: "Inspecting browser page state.",
          tool_calls: [mkCall("browser_snapshot", {})],
        };
      }
      if (step === 2) {
        const snap = toolResults[1]?.content ?? "";
        if (/login|mfa|password|sign in/i.test(snap)) {
          return {
            provider: this.name,
            model: this.model,
            content: "Detected Login + MFA gate; requesting human takeover.",
            tool_calls: [mkCall("request_human_takeover", { reason: "Login and MFA verification required" })],
          };
        }
        return {
          provider: this.name,
          model: this.model,
          content: `Browser page inspected: ${snap}`,
          tool_calls: [],
        };
      }
      return {
        provider: this.name,
        model: this.model,
        content: "Paused for human takeover on Login/MFA page. Waiting for handback.",
        tool_calls: [],
      };
    }

    // Default interactive turn: run a quick workspace check
    if (step === 0) {
      return {
        provider: this.name,
        model: this.model,
        content: "Checking cloud computer environment.",
        tool_calls: [mkCall("shell_exec", { cmd: "hostname && uname -sr && ls -la /home/agent/workspace" })],
      };
    }
    return {
      provider: this.name,
      model: this.model,
      content: `Cloud computer ready. Output:\n${toolResults[0]?.content ?? ""}`,
      tool_calls: [],
    };
  }
}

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

interface ResponsesOutputContentPart {
  type?: string;
  text?: string;
}

interface ResponsesOutputItem extends Record<string, unknown> {
  type?: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  role?: string;
  content?: ResponsesOutputContentPart[] | string;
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

  async complete(messages: ChatMessage[], tools: ToolDef[]): Promise<LLMResponse> {
    if (this.apiMode === "responses") {
      return this.completeViaResponses(messages, tools);
    }
    return this.completeViaChat(messages, tools);
  }

  private async fetchWithRetry(url: string, body: string, apiLabel: string): Promise<Response> {
    const maxAttempts = 3;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
          },
          body,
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

  private async completeViaResponses(messages: ChatMessage[], tools: ToolDef[]): Promise<LLMResponse> {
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
    const payload: Record<string, unknown> = {
      model: this.model,
      ...(instructions ? { instructions } : {}),
      input,
      tools: tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
      tool_choice: "auto",
    };

    const res = await this.fetchWithRetry(
      `${this.baseUrl}/responses`,
      JSON.stringify(payload),
      "OpenAI Responses API",
    );

    const data = (await res.json()) as ResponsesApiPayload;
    const outputItems = Array.isArray(data.output) ? data.output : [];
    const toolCalls: ToolCall[] = [];
    const textParts: string[] = [];

    for (const item of outputItems) {
      if (item.type === "function_call") {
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
          textParts.push(item.content);
        } else if (Array.isArray(item.content)) {
          for (const part of item.content) {
            if ((part.type === "output_text" || part.type === "text") && typeof part.text === "string") {
              textParts.push(part.text);
            }
          }
        }
      }
    }

    const content = textParts.join("\n").trim() || (typeof data.output_text === "string" ? data.output_text : "");
    const usage: LLMUsage | undefined = data.usage
      ? {
          input_tokens: Number(data.usage.input_tokens ?? 0),
          output_tokens: Number(data.usage.output_tokens ?? 0),
          total_tokens: Number(data.usage.total_tokens ?? 0),
        }
      : undefined;

    return {
      content,
      tool_calls: toolCalls,
      provider: this.name,
      model: this.model,
      api_mode: "responses",
      response_id: data.id,
      usage,
      raw_output_items: outputItems,
    };
  }

  private async completeViaChat(messages: ChatMessage[], tools: ToolDef[]): Promise<LLMResponse> {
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

    const payload = {
      model: this.model,
      messages: serializedMessages,
      tools: tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
      tool_choice: "auto",
    };

    const res = await this.fetchWithRetry(
      `${this.baseUrl}/chat/completions`,
      JSON.stringify(payload),
      "OpenAI Chat API",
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
    const usage: LLMUsage | undefined = data.usage
      ? {
          input_tokens: Number(data.usage.prompt_tokens ?? 0),
          output_tokens: Number(data.usage.completion_tokens ?? 0),
          total_tokens: Number(data.usage.total_tokens ?? 0),
        }
      : undefined;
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

export function createLLMProviderFromEnv(): LLMProvider {
  const mode = (process.env.LLM_PROVIDER ?? "").toLowerCase();
  if (mode === "openai" || (mode === "" && process.env.OPENAI_API_KEY && process.argv.includes("--live-openai"))) {
    return new OpenAICompatibleProvider();
  }
  return new MockLLMProvider();
}
