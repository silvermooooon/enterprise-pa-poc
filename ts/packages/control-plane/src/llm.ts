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
  complete(messages: ChatMessage[], tools: ToolDef[], opts?: { signal?: AbortSignal }): Promise<LLMResponse>;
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
  {
    name: "schedule_follow_up",
    description:
      "Register a one-shot follow-up deadline or reminder timer that enqueues into the Event Inbox once fired and marks itself completed.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Follow-up reminder title" },
        delay_seconds: { type: "number", description: "Delay in seconds until reminder fires" },
        prompt: { type: "string", description: "Instruction to execute when follow-up fires" },
        tracker_id: { type: "string", description: "Optional associated tracker ID" },
      },
      required: ["title", "delay_seconds", "prompt"],
    },
  },
  {
    name: "memory_read",
    description:
      "Read a curated or deep memory file from /home/agent/SOUL.md, /home/agent/MEMORY.md, or /home/agent/memory/{notes,wiki,tracking}/...",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path inside /home/agent/memory/ or SOUL.md / MEMORY.md" },
      },
      required: ["path"],
    },
  },
  {
    name: "memory_write",
    description:
      "Store durable knowledge (rules + how we know it's true + known traps; never live mutable external state or secrets). Blocked in incognito threads.",
    parameters: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["global", "thread"], description: "Memory scope" },
        category: { type: "string", enum: ["rule", "fact", "entity", "preference", "procedure", "wiki"] },
        path: { type: "string", description: "Optional explicit memory path under /home/agent/memory/" },
        title: { type: "string", description: "Topic or note title" },
        content: { type: "string", description: "Durable knowledge content" },
        evidence: { type: "string", description: "How we know this is true (tool output, user confirmation, file path)" },
        traps: { type: "string", description: "Optional known traps or caveats" },
        salience: { type: "number", description: "Importance score between 0 and 1" },
        replace: { type: "boolean", description: "Whether to replace existing file content" },
      },
      required: ["content"],
    },
  },
  {
    name: "memory_search",
    description:
      "Just-in-Time hybrid BM25 + salience + recency search across MEMORY.md, memory/notes/, memory/wiki/, memory/tracking/, and memory/episodes/.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query in English or Chinese" },
        layers: { type: "array", items: { type: "string" }, description: "Optional layer filter" },
        limit: { type: "number", description: "Max hits to return" },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_tag_salience",
    description: "Append a lightweight online salience tag into today's episodic trace for offline Dreaming consolidation.",
    parameters: {
      type: "object",
      properties: {
        tag: { type: "string", description: "Topic tag" },
        summary: { type: "string", description: "Concise observation or decision" },
        evidence: { type: "string", description: "Supporting evidence" },
        importance: { type: "number", description: "Salience 0..1" },
      },
      required: ["tag", "summary"],
    },
  },
  {
    name: "memory_forget",
    description: "Remove or supersede an outdated memory note or fact and reindex.",
    parameters: {
      type: "object",
      properties: {
        fact_or_path: { type: "string", description: "Path under memory/ or exact fact text to forget" },
      },
      required: ["fact_or_path"],
    },
  },
  {
    name: "tracker_create",
    description: "Create a continuous Tracking monitor (quiet-by-default; notifies via Outbox only on material change).",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        criteria: { type: "string" },
        check_type: { type: "string", enum: ["file", "command", "url", "prompt"] },
        check_target: { type: "string" },
        notify_on: { type: "string", enum: ["change_only", "always", "threshold"] },
      },
      required: ["title"],
    },
  },
  {
    name: "tracker_update",
    description: "Update an existing tracker's status, criteria, or momentum.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        status: { type: "string", enum: ["active", "needs_attention", "paused", "completed"] },
        momentum: { type: "string" },
        criteria: { type: "string" },
      },
      required: ["id"],
    },
  },
  {
    name: "tracker_check_now",
    description: "Immediately evaluate a continuous Tracking monitor through the Event Inbox & Quiet Outbox.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Tracker ID" },
      },
      required: ["id"],
    },
  },
  {
    name: "goal_create",
    description: "Create a hierarchical user Goal.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        description: { type: "string" },
        category: { type: "string", enum: ["productivity", "career", "finance", "health", "interests", "custom"] },
      },
      required: ["title"],
    },
  },
  {
    name: "goal_add_subgoal",
    description: "Add a nested sub-goal under an existing parent Goal.",
    parameters: {
      type: "object",
      properties: {
        parent_id: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
      },
      required: ["parent_id", "title"],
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

  async complete(messages: ChatMessage[], _tools: ToolDef[], opts?: { signal?: AbortSignal }): Promise<LLMResponse> {
    if (opts?.signal?.aborted) {
      throw new Error("Request aborted");
    }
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

    // Pattern M1: Verbose tool output benchmark (for observation masking + /compact verification)
    if (/VERBOSE_TOOL_STEP/i.test(lastUser)) {
      if (step === 0) {
        const tagMatch = /VERBOSE_TOOL_STEP[_:]?([A-Za-z0-9_-]+)/i.exec(lastUser);
        const label = tagMatch ? tagMatch[1] : "1";
        return {
          provider: this.name,
          model: this.model,
          content: `Running verbose diagnostic step ${label}.`,
          tool_calls: [
            mkCall("shell_exec", {
              cmd: `node -e "console.log('DIAG_${label}:' + 'X'.repeat(900) + ':END_${label}')"`,
            }),
          ],
        };
      }
      return {
        provider: this.name,
        model: this.model,
        content: `Completed diagnostic step cleanly. Key context noted: ${lastUser.slice(0, 140)}`,
        tool_calls: [],
      };
    }

    // Pattern M2: Recall key fact after Context Compaction (<compaction_summary>)
    if (/RECALL_COMPACTED_FACT/i.test(lastUser)) {
      const compMsg = messages.find((m) => m.role === "system" && m.content.includes("<compaction_summary>"));
      const extracted = compMsg
        ? compMsg.content
            .split("\n")
            .filter((l) => l.startsWith("- User:") || l.startsWith("- Tool(") || l.includes("CANARY") || l.includes("PROJECT_CODE"))
            .slice(0, 5)
            .join(" | ")
        : "no compaction summary found";
      return {
        provider: this.name,
        model: this.model,
        content: `Verified from compacted working context: ${extracted}`,
        tool_calls: [],
      };
    }

    // Pattern M3: Explicit memory write (store durable rule + evidence + trap)
    if (/MEMORY_STORE_RULE|记住以下规则|写入长期记忆/i.test(lastUser)) {
      if (step === 0) {
        const titleMatch = /title=([^\n;]+)/i.exec(lastUser);
        const evidenceMatch = /evidence=([^\n;]+)/i.exec(lastUser);
        const trapMatch = /trap=([^\n;]+)/i.exec(lastUser);
        return {
          provider: this.name,
          model: this.model,
          content: "Saving durable memory rule with evidence and known traps.",
          tool_calls: [
            mkCall("memory_write", {
              scope: "global",
              category: "rule",
              title: titleMatch ? titleMatch[1].trim() : "deployment-policy",
              content: lastUser.replace(/MEMORY_STORE_RULE[:\s]*/i, "").trim(),
              evidence: evidenceMatch ? evidenceMatch[1].trim() : "Explicit user instruction verified in session",
              traps: trapMatch ? trapMatch[1].trim() : "Never assume defaults without checking verified config",
              salience: 0.9,
            }),
          ],
        };
      }
      return {
        provider: this.name,
        model: this.model,
        content: `已保存结构化长期记忆（含规则、依据与避坑提示）：${toolResults[0]?.content ?? "ok"}`,
        tool_calls: [],
      };
    }

    // Pattern M4: Explicit memory search (cross-session hybrid retrieval!)
    if (/MEMORY_SEARCH_QUERY|检索记忆|搜索长期记忆/i.test(lastUser)) {
      if (step === 0) {
        const q = lastUser.replace(/MEMORY_SEARCH_QUERY[:\s]*|检索记忆[:：\s]*|搜索长期记忆[:：\s]*/i, "").trim();
        return {
          provider: this.name,
          model: this.model,
          content: `Searching multi-tier memory for "${q}".`,
          tool_calls: [mkCall("memory_search", { query: q, limit: 5 })],
        };
      }
      let summary = toolResults[0]?.content ?? "";
      try {
        const parsed = JSON.parse(summary) as { hits?: Array<{ title: string; path: string; snippet: string }> };
        if (parsed.hits && parsed.hits.length > 0) {
          summary = parsed.hits.map((h) => `- **${h.title}** (\`${h.path}\`): ${h.snippet}`).join("\n");
        }
      } catch {}
      return {
        provider: this.name,
        model: this.model,
        content: `### 跨会话记忆检索结果\n\n${summary}`,
        tool_calls: [],
      };
    }

    // Pattern M5: Incognito canary message (pure acknowledgement, zero workspace side effects)
    if (/INCOGNITO_CANARY|无痕测试/i.test(lastUser)) {
      return {
        provider: this.name,
        model: this.model,
        content: "已收到无痕对话内容（仅在当前临时会话上下文内可见，不写入任何长期记忆或片段日志）。",
        tool_calls: [],
      };
    }

    // Pattern M6: Re-entrant tracker check tool call (verifies EventInbox non-deadlock!)
    const reentrantMatch = /REENTRANT_TRACKER_CHECK\s+([a-zA-Z0-9_-]+)/i.exec(lastUser);
    if (reentrantMatch) {
      if (step === 0) {
        return {
          provider: this.name,
          model: this.model,
          content: `Checking tracker ${reentrantMatch[1]} re-entrantly.`,
          tool_calls: [mkCall("tracker_check_now", { id: reentrantMatch[1] })],
        };
      }
      return {
        provider: this.name,
        model: this.model,
        content: `REENTRANT_TRACKER_CHECK_OK: ${toolResults[0]?.content?.slice(0, 200) ?? "ok"}`,
        tool_calls: [],
      };
    }

    // Pattern 1: Data analysis + script + Markdown report + HTML Space preview (verify_05 turn 1 & UX Case 1)
    if (
      /analy[sz]|sales\.json|html.*preview|\bspace\b|分析.*销售|销售数据|空间看板/i.test(lastUser) &&
      !/edit|append|update.*report|second/i.test(lastUser)
    ) {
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
          'const summary = { count: rows.length, total_revenue: total, top_region: top?.region || "N/A", top_revenue: top?.revenue || 0, rows };',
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
      let summary: { count: number; total_revenue: number; top_region: string; top_revenue: number; rows?: Array<{ region: string; revenue: number }> } = {
        count: 0,
        total_revenue: 0,
        top_region: "N/A",
        top_revenue: 0,
      };
      try {
        const parsed = JSON.parse(toolResults[2]?.content ?? "{}") as { stdout?: string };
        summary = JSON.parse((parsed.stdout ?? "{}").trim());
      } catch {}

      if (step === 3) {
        const tableRows = (summary.rows ?? [])
          .map((r) => `| ${r.region} | $${Number(r.revenue).toLocaleString("en-US")} | ${summary.total_revenue > 0 ? ((Number(r.revenue) / summary.total_revenue) * 100).toFixed(1) : "0.0"}% |`)
          .join("\n");
        const md = [
          "# Quarterly Sales Report",
          "",
          `- Records analyzed: **${summary.count}**`,
          `- Total revenue: **$${summary.total_revenue.toLocaleString("en-US")}**`,
          `- Top region: **${summary.top_region}** ($${summary.top_revenue.toLocaleString("en-US")})`,
          ...(tableRows
            ? ["", "## Regional Breakdown", "", "| Region | Revenue | Share |", "| --- | ---: | ---: |", tableRows]
            : []),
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
        const rowsHtml = (summary.rows ?? [])
          .map((r) => {
            const pct = summary.total_revenue > 0 ? Math.round((Number(r.revenue) / summary.total_revenue) * 100) : 0;
            return `<div class="bar-row"><div class="bar-label"><span>${r.region}</span><strong>$${Number(r.revenue).toLocaleString("en-US")} (${pct}%)</strong></div><div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div></div>`;
          })
          .join("");
        const html = [
          "<!doctype html><html><head><meta charset='utf-8'><title>Sales Space</title>",
          "<style>*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Display',system-ui,sans-serif;background:#f7f8fa;color:#181819;padding:24px}.wrap{max-width:640px;margin:0 auto}.card{background:#ffffff;border:1px solid #e9eaeb;border-radius:16px;padding:24px;box-shadow:0 4px 18px rgba(15,23,42,.05)}h1{margin:0 0 6px;font-size:20px;font-weight:700}.sub{margin:0 0 18px;color:#5c6066;font-size:13px}.kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:20px}.kpi{background:#f3f4f5;border-radius:12px;padding:12px 14px}.kpi .k{font-size:11px;color:#5c6066;margin-bottom:4px}.kpi .v{font-size:18px;font-weight:700;color:#0074e8}.bar-row{margin-bottom:12px}.bar-label{display:flex;justify-content:space-between;font-size:13px;margin-bottom:5px}.bar-track{height:8px;background:#e9eaeb;border-radius:999px;overflow:hidden}.bar-fill{height:100%;background:linear-gradient(90deg,#0074e8,#4b93ff);border-radius:999px}.badge{display:inline-block;margin-top:12px;padding:4px 10px;border-radius:999px;background:#e6f4ea;color:#137333;font-size:11px;font-weight:600}</style>",
          "</head><body><div class='wrap'><div class='card'><h1>Quarterly Sales Space</h1>",
          "<p class='sub'>Generated inside hardware-isolated microVM workspace.</p>",
          `<div class='kpis'><div class='kpi'><div class='k'>Total Revenue</div><div class='v'>$${summary.total_revenue.toLocaleString("en-US")}</div></div><div class='kpi'><div class='k'>Top Region</div><div class='v'>${summary.top_region}</div></div><div class='kpi'><div class='k'>Regions</div><div class='v'>${summary.count}</div></div></div>`,
          rowsHtml,
          "<p id='report-status' class='badge'>ANALYSIS_COMPLETE</p></div></div></body></html>",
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
        content: [
          "### 季度销售分析已完成",
          "",
          "已在你的专属安全云电脑中运行 `analyze.js` 并生成分析报告与交互式空间看板：",
          "",
          `| 指标 | 数值 |`,
          `| --- | --- |`,
          `| 分析区域数 | **${summary.count}** |`,
          `| 季度总营收 | **$${summary.total_revenue.toLocaleString("en-US")}** |`,
          `| 领先大区 | **${summary.top_region}** ($${summary.top_revenue.toLocaleString("en-US")}) |`,
          "",
          "生成的文件与空间：",
          "- 分析脚本：`/home/agent/workspace/analyze.js`",
          "- Markdown 报告：`/home/agent/workspace/report.md`",
          "- 交互空间：`sales-dashboard.html`（点击下方卡片即可在右侧工作台预览）",
        ].join("\n"),
        tool_calls: [],
      };
    }

    // Pattern 3: Background 7x24 Cron wake task (verify_05 cron wake & UX Case 5)
    if (/cron|background|scheduled|heartbeat|定时|巡检|心跳/i.test(lastUser)) {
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
      let line = "OK";
      try {
        const parsed = JSON.parse(toolResults[0]?.content ?? "{}") as { stdout?: string };
        line = (parsed.stdout ?? "OK").trim();
      } catch {
        line = toolResults[0]?.content ?? "OK";
      }
      return {
        provider: this.name,
        model: this.model,
        content: `### 定时后台任务执行完成\n\n已在自动唤醒的云电脑中写入巡检日志：\n\n\`\`\`text\n${line}\n\`\`\``,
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
        content: "Updated `/home/agent/workspace/report.md` with Executive Note (`TURN_2_VERIFIED_CONTINUITY`).",
        tool_calls: [],
      };
    }

    // Pattern 4: Browser task with Login/MFA Human Takeover (verify_06 & UX Case 3)
    const urlMatch = /https?:\/\/[^\s"'<>]+/.exec(lastUser);
    if (/browser|login|dashboard|takeover|mfa|浏览器|登录|接管|内网后台/i.test(lastUser)) {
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
        let snapUrl = "";
        let snapTitle = "Authenticated Dashboard";
        let snapText = "";
        try {
          const parsed = JSON.parse(toolResults[0]?.content ?? "{}") as { url?: string; title?: string; text?: string };
          snapUrl = parsed.url ?? "";
          snapTitle = parsed.title ?? snapTitle;
          snapText = parsed.text ?? "";
        } catch {
          snapText = toolResults[0]?.content ?? "";
        }
        return {
          provider: this.name,
          model: this.model,
          content: [
            "### 人工接管已完成，已读取认证后后台数据",
            "",
            `- 当前页面：**${snapTitle}** (\`${snapUrl || "authenticated"}\`)`,
            `- 提取内容：`,
            "",
            "```text",
            snapText.trim(),
            "```",
          ].join("\n"),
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
      if (step === 1 || (step === 0 && !urlMatch)) {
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
            tool_calls: [mkCall("request_human_takeover", { reason: "检测到企业 SSO 登录与 MFA 验证页面，需要你通过实时画面完成认证" })],
          };
        }
        return {
          provider: this.name,
          model: this.model,
          content: `已完成浏览器页面检查：\n\n\`\`\`json\n${snap.slice(0, 600)}\n\`\`\``,
          tool_calls: [],
        };
      }
      return {
        provider: this.name,
        model: this.model,
        content: "已暂停 Agent 浏览器控制，等待你完成登录/MFA 后交还控制权。",
        tool_calls: [],
      };
    }

    // Pattern 5: Read & summarize a specific workspace file (e.g., Side Chat reading report.md from shared Cloud VM!)
    const filePathMatch = /(\/home\/agent\/[^\s"'<>，。；]+)/.exec(lastUser);
    if (filePathMatch || /report\.md/i.test(lastUser)) {
      const targetPath = filePathMatch ? filePathMatch[1] : "/home/agent/workspace/report.md";
      if (step === 0) {
        return {
          provider: this.name,
          model: this.model,
          content: `Reading ${targetPath} from shared persistent workspace.`,
          tool_calls: [mkCall("read_file", { path: targetPath })],
        };
      }
      let content = "";
      try {
        const parsed = JSON.parse(toolResults[0]?.content ?? "{}") as { content?: string; error?: string };
        content = parsed.content ?? parsed.error ?? "";
      } catch {
        content = toolResults[0]?.content ?? "";
      }
      return {
        provider: this.name,
        model: this.model,
        content: [
          `### 已从共享云电脑读取 \`${targetPath}\``,
          "",
          "虽然当前是独立的支线对话上下文，但底层共享同一台持久化安全云电脑工作区。文件内容如下：",
          "",
          content.trim() || "_(文件为空)_",
        ].join("\n"),
        tool_calls: [],
      };
    }

    // Default interactive turn: run a quick workspace & VM environment check
    if (step === 0) {
      return {
        provider: this.name,
        model: this.model,
        content: "Checking cloud computer environment.",
        tool_calls: [mkCall("shell_exec", { cmd: "hostname && uname -sr && ls -la /home/agent/workspace" })],
      };
    }
    let outText = toolResults[0]?.content ?? "";
    try {
      const parsed = JSON.parse(outText) as { stdout?: string; stderr?: string };
      outText = `${parsed.stdout ?? ""}${parsed.stderr ?? ""}`.trim();
    } catch {}
    return {
      provider: this.name,
      model: this.model,
      content: [
        "### 专属企业云电脑已就绪",
        "",
        "当前微虚拟机环境与工作区快照：",
        "",
        "```bash",
        outText,
        "```",
      ].join("\n"),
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

  async complete(messages: ChatMessage[], tools: ToolDef[], opts?: { signal?: AbortSignal }): Promise<LLMResponse> {
    if (this.apiMode === "responses") {
      return this.completeViaResponses(messages, tools, opts?.signal);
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

  private async completeViaResponses(messages: ChatMessage[], tools: ToolDef[], signal?: AbortSignal): Promise<LLMResponse> {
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
      signal,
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
