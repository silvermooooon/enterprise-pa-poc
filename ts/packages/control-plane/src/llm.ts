export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
  name?: string;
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
}

export interface LLMProvider {
  readonly name: string;
  readonly model: string;
  complete(messages: ChatMessage[], tools: ToolDef[]): Promise<LLMResponse>;
}

export const AGENT_TOOLS: ToolDef[] = [
  {
    name: "shell_exec",
    description: "Run a shell command inside the user's isolated Linux microVM as unprivileged agent user.",
    parameters: {
      type: "object",
      properties: {
        cmd: { type: "string", description: "Shell command to execute" },
        cwd: { type: "string", description: "Optional working directory" },
      },
      required: ["cmd"],
    },
  },
  {
    name: "read_file",
    description: "Read a UTF-8 file from the user's microVM workspace.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Write a UTF-8 file into the user's microVM workspace.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "list_files",
    description: "List files in a directory inside the user's microVM.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "create_space_preview",
    description: "Save an HTML artifact under /home/agent/spaces/<name>.html for live preview.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        html: { type: "string" },
      },
      required: ["name", "html"],
    },
  },
  {
    name: "browser_navigate",
    description: "Navigate the user's isolated Browser Cell to a URL through host cdp-proxy.",
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
  },
  {
    name: "browser_snapshot",
    description: "Read the current browser URL, title, text, and AXTree node count.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "browser_click",
    description: "Click a CSS selector on the active browser page.",
    parameters: {
      type: "object",
      properties: { selector: { type: "string" } },
      required: ["selector"],
    },
  },
  {
    name: "browser_type",
    description: "Type text into a CSS selector on the active browser page.",
    parameters: {
      type: "object",
      properties: {
        selector: { type: "string" },
        text: { type: "string" },
      },
      required: ["selector", "text"],
    },
  },
  {
    name: "request_human_takeover",
    description: "Pause Agent browser control and hand over live display input to the human user for login/MFA/CAPTCHA.",
    parameters: {
      type: "object",
      properties: { reason: { type: "string" } },
      required: ["reason"],
    },
  },
  {
    name: "schedule_task",
    description: "Register an external 7x24 scheduled task in the host Control Plane.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        prompt: { type: "string" },
        delay_ms: { type: "number" },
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

    // Pattern 3: Background 7x24 Cron wake task (verify_05 cron wake)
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

/**
 * OpenAI-compatible Chat Completions provider (POST ${OPENAI_BASE_URL}/chat/completions).
 * Ready for live acceptance whenever OPENAI_API_KEY is configured.
 */
export class OpenAICompatibleProvider implements LLMProvider {
  public readonly name = "openai";
  public readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(opts?: { apiKey?: string; baseUrl?: string; model?: string }) {
    this.apiKey = opts?.apiKey ?? process.env.OPENAI_API_KEY ?? "";
    this.baseUrl = (opts?.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.model = opts?.model ?? process.env.OPENAI_MODEL ?? "gpt-4o-mini";
    if (!this.apiKey) {
      throw new Error("OPENAI_API_KEY is required for OpenAICompatibleProvider");
    }
  }

  async complete(messages: ChatMessage[], tools: ToolDef[]): Promise<LLMResponse> {
    const payload = {
      model: this.model,
      messages: messages.map((m) => {
        if (m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0) {
          return {
            role: "assistant",
            content: m.content || null,
            tool_calls: m.tool_calls.map((tc) => ({
              id: tc.id,
              type: "function",
              function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
            })),
          };
        }
        if (m.role === "tool") {
          return { role: "tool", tool_call_id: m.tool_call_id, content: m.content };
        }
        return { role: m.role, content: m.content };
      }),
      tools: tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
      tool_choice: "auto",
    };

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`OpenAI API ${res.status}: ${errText}`);
    }
    const data = (await res.json()) as {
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
    return {
      content: msg?.content ?? "",
      tool_calls: toolCalls,
      provider: this.name,
      model: this.model,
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
