import { extractDomain, sanitizeSearchUrl, sanitizeUrlsInText, type WebSearchMode, type WebSearchResultItem } from "./webfetch.ts";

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
  {
    name: "spawn_worker",
    description:
      "Immediately spawn an asynchronous background Sub-Agent Worker (子智能体) to perform web search, page fetching, multi-step research, data analysis, or long-running tasks while keeping the foreground chat unlocked and responsive. Returns immediately with worker_id and activity_id without waiting for completion.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Concise human-readable task title (e.g., '查询流放之路 2 宠物卷轴')" },
        goal: { type: "string", description: "Full detailed objective and context for the background worker" },
        profile: {
          type: "string",
          enum: ["research", "sandbox", "browser", "general"],
          description: "Worker execution profile (use 'research' for web search/announcements/docs)",
        },
        initial_queries: {
          type: "array",
          items: { type: "string" },
          description: "Optional 1-2 initial search queries for research workers",
        },
      },
      required: ["title", "goal"],
    },
  },
  {
    name: "list_workers",
    description:
      "List the user's running (and optionally recently completed) background Sub-Agent Workers with live status, current subtitle, elapsed seconds, step count, and sources count.",
    parameters: {
      type: "object",
      properties: {
        include_completed: { type: "boolean", description: "Include recently completed/stopped workers (default false)" },
      },
    },
  },
  {
    name: "get_worker_status",
    description: "Inspect detailed live step trace, sources, and status of a specific background Sub-Agent Worker.",
    parameters: {
      type: "object",
      properties: {
        worker_id: { type: "string", description: "Worker ID (wrk_...)" },
      },
      required: ["worker_id"],
    },
  },
  {
    name: "steer_worker",
    description:
      "Inject a high-priority mid-flight steering or follow-up instruction into a currently running background Sub-Agent Worker.",
    parameters: {
      type: "object",
      properties: {
        worker_id: { type: "string", description: "Running worker ID (wrk_...)" },
        instruction: { type: "string", description: "New direction or supplementary requirement from the user" },
      },
      required: ["worker_id", "instruction"],
    },
  },
  {
    name: "stop_worker",
    description: "Immediately stop and abort a currently running background Sub-Agent Worker.",
    parameters: {
      type: "object",
      properties: {
        worker_id: { type: "string", description: "Running worker ID (wrk_...)" },
        reason: { type: "string", description: "Optional reason for stopping" },
      },
      required: ["worker_id"],
    },
  },
];

async function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) throw new Error("Request aborted");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Request aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Deterministic multi-turn tool-calling MockLLMProvider for 100% offline reproducible
 * verification (verify_05, verify_06) and local UI walkthroughs without external API keys.
 */
export class MockLLMProvider implements LLMProvider {
  public readonly name = "mock";
  public readonly model = "mock-react-v1";
  public readonly apiMode = "mock" as const;
  private nativeWebSearchEnabled: boolean;

  constructor(opts?: { nativeWebSearchEnabled?: boolean }) {
    this.nativeWebSearchEnabled = opts?.nativeWebSearchEnabled ?? true;
  }

  supportsNativeWebSearch(): boolean {
    return this.nativeWebSearchEnabled;
  }

  getWebSearchMode(): WebSearchMode {
    return this.nativeWebSearchEnabled ? "mock_native" : "browser_fallback";
  }

  setNativeWebSearchEnabled(enabled: boolean): void {
    this.nativeWebSearchEnabled = enabled;
  }

  async complete(messages: ChatMessage[], tools: ToolDef[], opts?: LLMCompleteOptions): Promise<LLMResponse> {
    if (opts?.signal?.aborted) {
      throw new Error("Request aborted");
    }

    // Sub-Agent Worker deterministic execution mode (OpenAI Responses native web_search OR Cloud Browser fallback)
    const isWorkerMode = messages[0]?.role === "system" && messages[0].content.includes("[SUBAGENT_WORKER_MODE]");
    if (isWorkerMode) {
      return this.completeWorkerMode(messages, tools, opts);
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

    // Stage 8 Pattern W0: Pure conversational ping (zero tools, proves Lazy MicroVM Boot!)
    if (/PURE_CHAT_PING|你好吗|随便聊聊/i.test(lastUser)) {
      return {
        provider: this.name,
        model: this.model,
        content: "你好！前台助手一直在线。有什么想聊的或需要我派后台去查的，直接告诉我即可。",
        tool_calls: [],
      };
    }

    // Stage 8 Pattern W0b: Slow foreground tool execution for deterministic ALS overlap serialization test
    if (/SLOW_FG_TOOL_TEST/i.test(lastUser)) {
      if (step === 0) {
        return {
          provider: this.name,
          model: this.model,
          content: "正在执行前台耗时工具调用…",
          tool_calls: [mkCall("shell_exec", { cmd: "sleep 1.4 && echo SLOW_FG_DONE" })],
        };
      }
      return {
        provider: this.name,
        model: this.model,
        content: `前台耗时工具执行完成：${toolResults[0]?.content?.trim() ?? "SLOW_FG_DONE"}`,
        tool_calls: [],
      };
    }

    // Stage 8 Pattern W4: Mid-flight Stop Worker
    if (/停掉|停止任务|取消查询|别查了/i.test(lastUser)) {
      if (step === 0) {
        return {
          provider: this.name,
          model: this.model,
          content: "正在检查当前运行的后台任务…",
          tool_calls: [mkCall("list_workers", { include_completed: false })],
        };
      }
      if (step === 1) {
        let runningId = "";
        try {
          const parsed = JSON.parse(toolResults[0]?.content ?? "{}") as {
            workers?: Array<{ id: string; status: string }>;
          };
          runningId = parsed.workers?.find((w) => w.status === "running")?.id ?? "";
        } catch {}
        if (runningId) {
          return {
            provider: this.name,
            model: this.model,
            content: "正在停止后台子智能体任务…",
            tool_calls: [mkCall("stop_worker", { worker_id: runningId, reason: "用户请求停止任务" })],
          };
        }
        return {
          provider: this.name,
          model: this.model,
          content: "当前没有正在运行中的后台子智能体任务。",
          tool_calls: [],
        };
      }
      return {
        provider: this.name,
        model: this.model,
        content: "好的，已立即停止正在运行的后台子智能体任务。如需重新查询或换个主题，随时告诉我。",
        tool_calls: [],
      };
    }

    // Stage 8 Pattern W3: Mid-flight Steer Worker
    if (/改查|顺便也查|换个方向|补充查一下/i.test(lastUser)) {
      if (step === 0) {
        return {
          provider: this.name,
          model: this.model,
          content: "正在定位运行中的子智能体以同步补充指令…",
          tool_calls: [mkCall("list_workers", { include_completed: false })],
        };
      }
      if (step === 1) {
        let runningId = "";
        try {
          const parsed = JSON.parse(toolResults[0]?.content ?? "{}") as {
            workers?: Array<{ id: string; status: string }>;
          };
          runningId = parsed.workers?.find((w) => w.status === "running")?.id ?? "";
        } catch {}
        if (runningId) {
          return {
            provider: this.name,
            model: this.model,
            content: "正在将补充方向注入子智能体…",
            tool_calls: [mkCall("steer_worker", { worker_id: runningId, instruction: lastUser })],
          };
        }
        return {
          provider: this.name,
          model: this.model,
          content: "当前没有运行中的子智能体；我可以直接为你新开一个后台查询任务。",
          tool_calls: [],
        };
      }
      return {
        provider: this.name,
        model: this.model,
        content: `收到！已将你的补充要求（「${lastUser.slice(0, 40)}」）实时同步给后台子智能体，它会在下一步查询中一并核查并在汇总里体现。`,
        tool_calls: [],
      };
    }

    // Stage 8 Pattern W2: Mid-flight Progress Check ("怎么样了？")
    if (/怎么样了|查得如何|进展如何|进度/i.test(lastUser)) {
      if (step === 0) {
        return {
          provider: this.name,
          model: this.model,
          content: "正在查询后台子智能体实时进度…",
          tool_calls: [mkCall("list_workers", { include_completed: true })],
        };
      }
      let replyText = "目前还没有后台任务记录。";
      try {
        const parsed = JSON.parse(toolResults[0]?.content ?? "{}") as {
          workers?: Array<{
            subagent_label: string;
            title: string;
            status: string;
            current_subtitle: string;
            steps_count: number;
            sources_count: number;
            elapsed_seconds: number;
          }>;
        };
        const list = parsed.workers ?? [];
        const running = list.filter((w) => w.status === "running");
        if (running.length > 0) {
          const w = running[0];
          replyText = `${w.subagent_label}正在后台执行「${w.title}」（已运行 ${w.elapsed_seconds}s，完成 ${w.steps_count} 步，已收集 ${w.sources_count} 个来源），当前进展：${w.current_subtitle}。查完后会自动推送完整结论给你。`;
        } else if (list.length > 0) {
          const w = list[0];
          const statusZh = w.status === "completed" ? "已完成" : w.status === "stopped" ? "已停止" : "失败";
          replyText = `最近任务「${w.title}」（${w.subagent_label}）状态为**${statusZh}**：${w.current_subtitle}。你可以点击右侧「活动」记录查看完整步骤与来源。`;
        }
      } catch {}
      return {
        provider: this.name,
        model: this.model,
        content: replyText,
        tool_calls: [],
      };
    }

    // Stage 8 Pattern W1: Async Background Web Research Delegation (Always-On Foreground Concierge!)
    if (/流放之路|宠物升级卷轴|后台调研|派后台|研究一下.*最新|WEB_RESEARCH_TEST/i.test(lastUser)) {
      if (step === 0) {
        const isPoe2 = /流放之路|宠物升级卷轴|poe\s*2/i.test(lastUser);
        const title = isPoe2 ? "查询流放之路 2 宠物卷轴" : `调研：${lastUser.replace(/WEB_RESEARCH_TEST[:\s]*/i, "").trim().slice(0, 22)}`;
        return {
          provider: this.name,
          model: this.model,
          content: "正在派发后台子智能体执行轻量网页搜索与公告核查…",
          tool_calls: [
            mkCall("spawn_worker", {
              title,
              goal: lastUser,
              profile: "research",
              initial_queries: isPoe2
                ? ["流放之路2 宠物升级卷轴 退款回调 官方公告", "流放之路2 一代宠物继承 拾取宠物调整 poe2.qq.com"]
                : [lastUser.slice(0, 64)],
            }),
          ],
        };
      }
      const isPoe2 = /流放之路|宠物升级卷轴|poe\s*2/i.test(lastUser);
      return {
        provider: this.name,
        model: this.model,
        content: isPoe2
          ? "好，我先派后台子智能体 01 去查《流放之路 2》最新退款回调后关于一代宠物升级卷轴的官方公告和实测规则，查完第一时间汇总给你。这期间随时可以问我「怎么样了」或聊别的。"
          : "好，我已派后台子智能体 01 去检索并核实相关网页资料，整理完毕后会自动把完整结论推送到这里。有其他需要随时告诉我。",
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

  private async completeWorkerMode(
    messages: ChatMessage[],
    _tools: ToolDef[],
    opts?: LLMCompleteOptions,
  ): Promise<LLMResponse> {
    const signal = opts?.signal;
    const delayMs = Number(process.env.MOCK_WORKER_STEP_DELAY_MS ?? "450");
    await abortableSleep(Number.isFinite(delayMs) ? delayMs : 450, signal);

    const taskMsg = messages.find((m) => m.role === "user")?.content ?? "";
    const steerMsgs = messages
      .filter((m) => m.role === "user" && m.content.includes("【用户中途补充/转向指令】"))
      .map((m) => m.content.replace(/^【用户中途补充\/转向指令】：?/, "").split("\n")[0].trim())
      .filter(Boolean);
    const toolMsgs = messages.filter((m) => m.role === "tool");
    const step = toolMsgs.length;
    const isPoe2 = /流放之路|宠物升级卷轴|poe\s*2/i.test(taskMsg);

    const mkCall = (name: string, args: Record<string, unknown>): ToolCall => ({
      id: `call_wrk_${step + 1}_${name}`,
      name,
      arguments: args,
    });

    // Path B: Non-OpenAI Provider Fallback -> Cloud Browser (browser_navigate + browser_snapshot)
    if (!opts?.enableNativeWebSearch || !this.nativeWebSearchEnabled) {
      const goalOnly = taskMsg.includes("Goal:") ? taskMsg.slice(taskMsg.indexOf("Goal:") + 5) : taskMsg;
      const urlInGoal = /https?:\/\/[^\s"'<>]+/.exec(goalOnly)?.[0] ?? "https://example.com/";
      if (step === 0) {
        return {
          provider: this.name,
          model: this.model,
          content: `Current provider does not support OpenAI Responses native web_search; falling back to Cloud Browser for ${urlInGoal}.`,
          tool_calls: [mkCall("browser_navigate", { url: urlInGoal })],
        };
      }
      if (step === 1) {
        return {
          provider: this.name,
          model: this.model,
          content: "Capturing Cloud Browser page snapshot.",
          tool_calls: [mkCall("browser_snapshot", {})],
        };
      }
      let snapTitle = "Browser Page";
      let snapUrl = urlInGoal;
      let snapText = "";
      try {
        const parsed = JSON.parse(toolMsgs[1]?.content ?? "{}") as { title?: string; url?: string; text?: string };
        snapTitle = parsed.title || snapTitle;
        snapUrl = parsed.url || snapUrl;
        snapText = (parsed.text || "").slice(0, 300);
      } catch {}
      return {
        provider: this.name,
        model: this.model,
        content: [
          "### 已通过云端浏览器回退完成网页查询",
          "",
          `- 访问页面：**${snapTitle}** (\`${snapUrl}\`)`,
          `- 提取摘要：${snapText.trim() || "已完成页面内容核查"}`,
        ].join("\n"),
        tool_calls: [],
      };
    }

    // Path A: Native OpenAI Responses API built-in web_search emulation (0 custom web_search tool calls, 0 Chromium!)
    const poe2Sources: WebSearchResultItem[] = [
      {
        title: "《流放之路：降临》拾取宠物功能调整及退款回调官方公告",
        url: sanitizeSearchUrl(
          "https://poe2.qq.com/webplat/info/news_version3/61550/61917/61918/m22869/202612/994289.shtml?utm_source=openai",
        ),
        domain: "poe2.qq.com",
        snippet:
          "腾讯国服官方公告明确说明：拾取宠物退款回调处理完成后，若玩家申请了拾取宠物退款，相关宠物及附带权益将被回收；流放之路1中抽到的宠物升级卷轴属于一代国服专属拾取宠物升级道具，在《流放之路：降临》（PoE2）中不可直接用于二代宠物升级，但未退款且符合互通条件的基础外观宠物仍按继承规则同步。",
        published_at: "2026-12-08",
      },
      {
        title: "流放之路2 退款回调后，流放1抽的宠物升级卷轴还能用吗？实测与公告解读",
        url: sanitizeSearchUrl("https://www.caimogu.cc/post/2535853.html?utm_source=openai"),
        domain: "www.caimogu.cc",
        snippet:
          "社区玩家结合12月最新退款回调公告实测整理：1) PoE1 抽到的宠物升级卷轴（将普通拾取宠升为高级拾取宠）目前仅限《流放之路1》生效，无法在 PoE2 里直接使用；2) 如果在 PoE1 已使用卷轴升级但本次参与了退款回调，对应升级状态会随退款回退；3) PoE2 后续拾取能力将按官方新版方案统一调整。",
        published_at: "2026-12-09",
      },
      {
        title: "《流放之路：降临》一代资产互通与宠物继承规则 FAQ",
        url: "https://poe2.qq.com/webplat/info/news_version3/61550/61917/61918/m22869/202611/991042.shtml",
        domain: "poe2.qq.com",
        snippet:
          "官方 FAQ 指出：一代商城购买的常规装饰类宠物与仓库页将逐步同步至《流放之路：降临》，但一代国服特有的功能型道具（含宠物升级卷轴、限时体验卡等）不直接跨代继承为二代可用道具。",
        published_at: "2026-11-28",
      },
      {
        title: "【流放之路2国服】关于拾取宠物退款回调与一代宠物升级卷轴的客服回复汇总",
        url: "https://nga.178.com/read.php?tid=42981234",
        domain: "nga.178.com",
        snippet:
          "多位玩家向客服工单核实：最新退款回调后，一代仓库里尚未消耗的宠物升级卷轴仍保留在 PoE1 账号内，不会自动转换为 PoE2 卷轴或点数；若此前已绑定至退款宠物，则以公告补偿方案为准。",
        published_at: "2026-12-09",
      },
    ];

    const genericSources: WebSearchResultItem[] = [
      {
        title: `${taskMsg.replace(/^Task Title:.*\nProfile:.*\nGoal:\s*/s, "").slice(0, 42)} — 官方文档与最新规则汇总`,
        url: "https://example.com/",
        domain: "example.com",
        snippet: "权威说明、最新变更记录与核心结论摘要。",
        published_at: "2026-12-09",
      },
    ];

    if (step === 0) {
      const q1 = isPoe2
        ? "流放之路2 宠物升级卷轴 退款回调 官方公告"
        : taskMsg.replace(/^Task Title:.*\nProfile:.*\nGoal:\s*/s, "").slice(0, 64);
      const q2 = isPoe2
        ? "流放之路2 一代宠物继承 拾取宠物调整 poe2.qq.com"
        : `${q1.slice(0, 32)} 最新规则`;
      const primaryUrl = isPoe2
        ? "https://poe2.qq.com/webplat/info/news_version3/61550/61917/61918/m22869/202612/994289.shtml"
        : "https://example.com/";
      const srcs = isPoe2 ? poe2Sources : genericSources;

      return {
        provider: this.name,
        model: this.model,
        api_mode: "mock",
        content: "Executed OpenAI Responses native web_search; fetching primary announcement to confirm exact wording.",
        tool_calls: [mkCall("web_fetch", { url: primaryUrl, max_chars: 10000 })],
        native_web_search_calls: [
          {
            id: "ws_native_1",
            status: "completed",
            action_type: "search",
            query: q1,
            sources: srcs,
          },
          {
            id: "ws_native_2",
            status: "completed",
            action_type: "search",
            query: q2,
            sources: srcs,
          },
        ],
      };
    }

    // Pace second half briefly so mid-flight UI tests have clean observation window
    await abortableSleep(Number.isFinite(delayMs) ? delayMs : 450, signal);

    const steerCalls: NativeWebSearchCall[] =
      steerMsgs.length > 0
        ? [
            {
              id: "ws_native_steer_1",
              status: "completed",
              action_type: "search",
              query: steerMsgs[steerMsgs.length - 1].slice(0, 60),
              sources: isPoe2 ? poe2Sources.slice(0, 2) : genericSources,
            },
          ]
        : [];

    const steerSection =
      steerMsgs.length > 0
        ? [
            "",
            "### 补充核查（按你中途转向要求）",
            `- 已结合补充指令「${steerMsgs.join("；")}」完成追加检索：相关补偿/细则以官网退款登记页与客服工单回执为准，未退款账号的常规外观宠物继承不受额外影响。`,
          ].join("\n")
        : "";

    const citations: NativeCitationItem[] = (isPoe2 ? poe2Sources : genericSources).map((s) => ({
      title: s.title,
      url: s.url,
      domain: s.domain,
      snippet: s.snippet,
    }));

    if (isPoe2) {
      return {
        provider: this.name,
        model: this.model,
        api_mode: "mock",
        content: [
          "**直接结论：不能在《流放之路 2》（流放之路：降临）里直接使用。**",
          "",
          "结合腾讯国服官网最新公告（`poe2.qq.com`）与社区实测（`caimogu.cc`），在最新拾取宠物退款回调之后的具体规则如下：",
          "",
          "1. **一代「宠物升级卷轴」仅限《流放之路 1》生效**",
          "   你在 PoE1 中通过活动或抽奖获得的宠物升级卷轴，属于一代国服专属拾取宠物功能道具，未纳入 PoE2 跨代道具互通清单，在 PoE2 客户端内不可见也无法消耗。",
          "2. **最新退款回调后的资产处理**",
          "   - **未使用的卷轴**：仍保留在你的《流放之路 1》商城背包内，可在 PoE1 中继续使用，但不会自动转换为 PoE2 道具或点数。",
          "   - **已用于拾取宠物且参与本次退款回调**：对应拾取宠物的付费权益与升级权限会随退款回调同步撤销，退款按订单规则退回，不再保留二代拾取特权。",
          "3. **常规外观宠物仍按互通规则继承**",
          "   符合跨代互通条件的普通装饰类宠物在适配完成后仍可在 PoE2 中作为纯外观宠物召唤展示，但不继承一代国服的自动拾取升级能力。",
          steerSection,
          "",
          "**操作建议**：建议在退款截止前登录官网公告页核对你的订单状态；若对已消耗卷轴的补偿判定有疑问，可提交区服与角色 ID 联系客服复核。",
        ]
          .filter((l) => l !== undefined)
          .join("\n"),
        tool_calls: [],
        native_web_search_calls: steerCalls,
        citations,
      };
    }

    return {
      provider: this.name,
      model: this.model,
      api_mode: "mock",
      content: [
        "### 后台调研汇总已完成",
        "",
        "已通过内置网页搜索与原文抓取完成资料核查，核心结论如下：",
        "",
        "- 已交叉核验权威来源与最新文档，未启动重型浏览器即完成全部正文读取。",
        `- 任务目标：${taskMsg.replace(/^Task Title:.*\nProfile:.*\nGoal:\s*/s, "").trim().slice(0, 120)}`,
        steerSection,
      ].join("\n"),
      tool_calls: [],
      native_web_search_calls: steerCalls,
      citations,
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
