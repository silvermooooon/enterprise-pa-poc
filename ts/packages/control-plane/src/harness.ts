import crypto from "node:crypto";
import path from "node:path";
import { CDPClient, discoverPageTarget } from "./cdp-client.ts";
import type { UserEventBus } from "./events.ts";
import type { BrowserCellEndpoint, CDPProxyClient, SandboxdClient } from "./index.ts";
import { AGENT_TOOLS, type ChatMessage, type LLMProvider, type LLMUsage } from "./llm.ts";
import {
  HttpError,
  buildMaskedPromptHistory,
  compactConversationHistory,
  estimateHistoryTokens,
  validateSandboxFilePath,
  type CompactionResult,
  type MemoryManager,
  type WorkingContextStats,
} from "./memory.ts";
import type { ExternalScheduler } from "./scheduler.ts";
import type { TrackingManager } from "./tracking.ts";
import { webFetch, type WebSearchResultItem } from "./webfetch.ts";
import type { ActivityRun, SubAgentWorker, WorkerManager, WorkerProfile } from "./workers.ts";

export interface TurnToolTrace {
  tool: string;
  args: Record<string, unknown>;
  result: string;
}

export interface TurnStep {
  step_id: string;
  tool: string;
  label: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
  result: string;
  duration_ms: number;
}

export interface TurnArtifact {
  kind: "file" | "space";
  path: string;
  name: string;
  preview_url?: string;
}

export type TurnContentBlock =
  | { type: "markdown"; text: string }
  | { type: "tool_timeline"; steps: TurnStep[] }
  | { type: "artifact"; artifact: TurnArtifact }
  | { type: "space"; artifact: TurnArtifact }
  | { type: "takeover"; reason: string; status: "PENDING" | "COMPLETED" }
  | {
      type: "compaction_divider";
      mode: "compact" | "reset_handoff";
      tokens_before: number;
      tokens_after: number;
      messages_compacted: number;
      summary: string;
    }
  | { type: "outbox_notice"; source: string; title: string; message: string }
  | { type: "worker_sources"; sources: WebSearchResultItem[]; activity_id?: string; worker_id?: string };

export interface StructuredTurn {
  id: string;
  thread_id: string;
  user_id: string;
  user_prompt: string;
  attachments: string[];
  steps: TurnStep[];
  reply: string;
  artifacts: TurnArtifact[];
  blocks: TurnContentBlock[];
  takeover_requested: boolean;
  takeover_reason?: string;
  provider: string;
  model: string;
  api_mode?: string;
  created_at: string;
  completed_at: string;
  aborted?: boolean;
  stream_lane?: "main" | "subagent";
  proactive?: boolean;
  activity_id?: string;
  worker_id?: string;
  sources?: WebSearchResultItem[];
  quick_replies?: string[];
}

export interface ThreadSummary {
  id: string;
  user_id: string;
  title: string;
  is_main: boolean;
  incognito: boolean;
  pinned: boolean;
  archived: boolean;
  unread_count: number;
  created_at: string;
  updated_at: string;
  message_count: number;
  working_context?: WorkingContextStats;
}

export interface BrowserTaskInfo {
  id: string;
  title: string;
  url: string;
  domain: string;
  status: "idle" | "working" | "needs_you" | "completed" | "failed";
  reason?: string;
  thread_id?: string;
  thumbnail_b64?: string;
  updated_at: string;
}

export interface SpaceRecord {
  id: string;
  name: string;
  filename: string;
  path: string;
  format: "html" | "md";
  preview_url: string;
  size: number;
  updated_at?: string;
}

export interface AgentTurnResult {
  user_id: string;
  thread_id: string;
  turn_id: string;
  reply: string;
  provider: string;
  model: string;
  api_mode?: string;
  response_ids: string[];
  usage: LLMUsage;
  tool_traces: TurnToolTrace[];
  steps: TurnStep[];
  artifacts: TurnArtifact[];
  blocks: TurnContentBlock[];
  takeover_requested: boolean;
  takeover_reason?: string;
  spaces_created: string[];
  aborted?: boolean;
  turn: StructuredTurn;
}

export type TurnStreamEvent =
  | { event: "status"; data: { message: string } }
  | { event: "tool_start"; data: { step_id: string; tool: string; label: string; args: Record<string, unknown> } }
  | {
      event: "tool_end";
      data: {
        step_id: string;
        tool: string;
        label: string;
        ok: boolean;
        summary: string;
        result: string;
        duration_ms: number;
      };
    }
  | { event: "artifact"; data: TurnArtifact }
  | { event: "takeover_required"; data: { reason: string } }
  | { event: "done"; data: { turn: StructuredTurn } }
  | { event: "error"; data: { error: string } };

export interface HarnessTelemetry {
  llm_provider: string;
  llm_model: string;
  llm_api_mode: string;
  turns_executed: number;
  response_ids: string[];
  usage: LLMUsage;
  total_tokens: number;
  tool_calls_executed: Array<{ turn: number; tool: string; args: Record<string, unknown> }>;
}

const AGENT_SYSTEM_PROMPT = [
  "You are Enterprise PA — an Always-On Foreground Concierge (Meta Muse dual-lane architecture) paired with asynchronous background Sub-Agent Workers (子智能体) and a dedicated hardware-isolated Linux microVM for this user.",
  "",
  "ALWAYS-ON FOREGROUND CONCIERGE RULES:",
  "- DIRECT FAST REPLY (NO worker): For casual chat, greetings, pure knowledge/clarifications, memory read/write/search, progress checks ('怎么样了' / '查得如何' / '进度' -> call list_workers / get_worker_status and report live steps concisely in natural Chinese without English jargon like 'worker'), steering a running worker (steer_worker), or stopping a running worker (stop_worker) — answer directly in 1-3 crisp sentences.",
  "- ASYNC BACKGROUND DELEGATION (spawn_worker): For ANY web search, latest news, game patch/announcement lookup, external info verification, or multi-step research — IMMEDIATELY call `spawn_worker({ title, goal, profile: 'research', initial_queries })`, reply in 1-2 crisp, natural conversational Chinese sentences acknowledging that you dispatched the background sub-agent (and will push the summary as soon as it finishes), and END your turn immediately so the user stays completely unlocked!",
  "- LANGUAGE MATCHING FOR initial_queries: For Chinese queries (especially Chinese-server games/services like 《流放之路 2》/国服/退款回调/宠物升级卷轴), ALWAYS write `initial_queries` in CHINESE FIRST targeting official Chinese sites and communities (e.g. `流放之路2 宠物升级卷轴 退款回调 官方公告`, `流放之路 降临 拾取宠物 功能调整 公告`), NEVER English queries first.",
  "- NEVER call `browser_navigate` directly in the foreground turn for ordinary web searches, news, or static articles — delegate to a background worker (`spawn_worker`), which automatically uses OpenAI Responses API built-in `web_search` (or falls back to Cloud Browser in the background for other model providers).",
  "",
  "OPERATIONAL GUIDELINES (Workspace / Browser / Cron):",
  "- Use read_file, write_file, list_files, and shell_exec to inspect data, write and execute code or scripts (Node.js is available as `node`), and persist files under /home/agent/workspace.",
  "- Use create_space_preview to publish HTML dashboards or previews under /home/agent/spaces/<name>.html.",
  "- When asked to edit or append to an existing file, read it first with read_file and preserve all existing content and metrics.",
  "- If you are executing a triggered scheduled/background cron job, perform the requested action immediately using workspace tools—do NOT call schedule_task to re-schedule it.",
  "- For interactive browser tasks requiring login/SSO/MFA/visual takeover, use browser_navigate to open the requested URL and browser_snapshot to inspect the loaded page.",
  "- SECURITY POLICY: If browser_snapshot shows a Login form, SSO sign-in, password prompt, MFA/2FA prompt, or CAPTCHA, NEVER guess credentials or try to sign in yourself—immediately call request_human_takeover with a concise reason so the human user can complete authentication over the live VNC stream.",
  "- After human takeover completes (indicated by HUMAN_TAKEOVER_COMPLETED), call browser_snapshot to read the newly authenticated page and include the exact requested value verbatim in your final response.",
  "- Once all requested actions are complete, return a concise final summary with the requested values or file paths.",
].join("\n");

export interface HandbackResult {
  mode: string;
  active_tab_url: string;
  active_tab_title: string;
  ax_node_count: number;
  screenshot_bytes: number;
  modifier_resets_sent: number;
  pruned_messages: number;
  observation: string;
}

interface ThreadState {
  id: string;
  user_id: string;
  title: string;
  is_main: boolean;
  incognito: boolean;
  pinned: boolean;
  archived: boolean;
  unread_count: number;
  created_at: string;
  updated_at: string;
  history: ChatMessage[];
  turns: StructuredTurn[];
}

export function describeToolStep(toolName: string, args: Record<string, unknown>): string {
  switch (toolName) {
    case "read_file": {
      const p = String(args.path ?? "");
      return `读取文件 ${path.posix.basename(p) || p}`;
    }
    case "write_file": {
      const p = String(args.path ?? "");
      return `写入文件 ${path.posix.basename(p) || p}`;
    }
    case "list_files": {
      const p = String(args.path ?? "/home/agent/workspace");
      return `浏览目录 ${p}`;
    }
    case "shell_exec": {
      const cmd = String(args.cmd ?? "").trim();
      const short = cmd.length > 42 ? `${cmd.slice(0, 42)}…` : cmd;
      return `在云电脑执行命令：${short}`;
    }
    case "create_space_preview": {
      const n = String(args.name ?? "space");
      return `发布交互式空间 ${n.endsWith(".html") ? n : `${n}.html`}`;
    }
    case "browser_navigate": {
      const u = String(args.url ?? "");
      return `打开云端浏览器：${u}`;
    }
    case "browser_snapshot":
      return "检查浏览器页面状态";
    case "browser_click":
      return `点击页面元素 ${String(args.selector ?? "")}`;
    case "browser_type":
      return `输入表单内容 ${String(args.selector ?? "")}`;
    case "request_human_takeover":
      return "请求人工接管浏览器认证";
    case "schedule_task":
      return `注册 7×24 定时任务 ${String(args.name ?? "")}`;
    case "schedule_follow_up":
      return `设定跟进提醒 ${String(args.title ?? "")}`;
    case "memory_read":
      return `读取记忆 ${path.posix.basename(String(args.path ?? "MEMORY.md"))}`;
    case "memory_write":
      return `写入长期记忆 ${String(args.title ?? args.path ?? "note")}`;
    case "memory_search":
      return `检索多层记忆：${String(args.query ?? "").slice(0, 32)}`;
    case "memory_tag_salience":
      return `标记关键片段：${String(args.tag ?? "")}`;
    case "memory_forget":
      return `移除过时记忆：${String(args.fact_or_path ?? "").slice(0, 32)}`;
    case "tracker_create":
      return `创建追踪项 ${String(args.title ?? "")}`;
    case "tracker_update":
      return `更新追踪项 ${String(args.id ?? "")}`;
    case "tracker_check_now":
      return `立即检查追踪项 ${String(args.id ?? "")}`;
    case "goal_create":
      return `创建目标 ${String(args.title ?? "")}`;
    case "goal_add_subgoal":
      return `添加子目标 ${String(args.title ?? "")}`;
    case "spawn_worker":
      return `派发后台子智能体：${String(args.title ?? "后台调研")}`;
    case "list_workers":
      return "查询后台子智能体实时进度";
    case "get_worker_status":
      return `查看子智能体状态 ${String(args.worker_id ?? "")}`;
    case "steer_worker":
      return `调整后台任务方向：${String(args.instruction ?? "").slice(0, 32)}`;
    case "stop_worker":
      return `停止后台子智能体 ${String(args.worker_id ?? "")}`;
    case "web_fetch":
      return `抓取网页正文：${String(args.url ?? "").slice(0, 40)}`;
    default:
      return `调用工具 ${toolName}`;
  }
}

function summarizeToolResult(toolName: string, resultStr: string): { ok: boolean; summary: string } {
  try {
    const parsed = JSON.parse(resultStr) as Record<string, unknown>;
    if (typeof parsed.error === "string" && parsed.error) {
      return { ok: false, summary: parsed.error.slice(0, 140) };
    }
    switch (toolName) {
      case "read_file": {
        const content = String(parsed.content ?? "");
        return { ok: true, summary: `已读取 ${content.length} 字节` };
      }
      case "write_file":
        return { ok: true, summary: `已写入 ${String(parsed.written ?? 0)} 字节` };
      case "list_files": {
        const entries = Array.isArray(parsed.entries) ? parsed.entries.length : 0;
        return { ok: true, summary: `共 ${entries} 项` };
      }
      case "shell_exec": {
        const rc = Number(parsed.exit_code ?? 0);
        const out = String(parsed.stdout ?? "").trim().replace(/\s+/g, " ");
        return {
          ok: rc === 0,
          summary: out ? `exit=${rc} · ${out.slice(0, 90)}` : `exit=${rc}`,
        };
      }
      case "create_space_preview":
        return { ok: true, summary: `已发布 ${String(parsed.preview_url ?? parsed.file ?? "")}` };
      case "browser_navigate":
        return { ok: true, summary: `已加载 ${String(parsed.navigated ?? "")}` };
      case "browser_snapshot":
        return {
          ok: true,
          summary: `${String(parsed.title ?? "页面")} (AX ${String(parsed.axNodeCount ?? 0)} nodes)`,
        };
      case "request_human_takeover":
        return { ok: true, summary: `已切换至 HUMAN_TAKEOVER：${String(parsed.reason ?? "")}` };
      case "spawn_worker":
        return {
          ok: parsed.ok !== false,
          summary: `已启动 ${String(parsed.subagent_label ?? "子智能体 01")} · ${String(parsed.title ?? "")}`,
        };
      case "list_workers": {
        const count = Array.isArray(parsed.workers) ? parsed.workers.length : 0;
        return { ok: true, summary: `查询到 ${count} 个后台任务` };
      }
      case "get_worker_status":
        return { ok: true, summary: `${String(parsed.subagent_label ?? "子智能体")} · ${String(parsed.status ?? "")}` };
      case "steer_worker":
        return { ok: parsed.ok !== false, summary: "已实时同步转向指令" };
      case "stop_worker":
        return { ok: parsed.ok !== false, summary: "已停止后台子智能体" };
      case "web_fetch":
        return {
          ok: parsed.ok !== false,
          summary: parsed.ok !== false ? `已读取 ${String(parsed.title ?? parsed.domain ?? "")}` : String(parsed.error ?? "fetch error"),
        };
      default:
        return { ok: true, summary: resultStr.slice(0, 100) };
    }
  } catch {
    return { ok: true, summary: resultStr.slice(0, 100) };
  }
}

function buildContentBlocks(
  steps: TurnStep[],
  reply: string,
  artifacts: TurnArtifact[],
  takeoverRequested: boolean,
  takeoverReason?: string,
): TurnContentBlock[] {
  const blocks: TurnContentBlock[] = [];
  if (steps.length > 0) {
    blocks.push({ type: "tool_timeline", steps });
  }
  if (reply.trim()) {
    blocks.push({ type: "markdown", text: reply });
  }
  if (takeoverRequested) {
    blocks.push({
      type: "takeover",
      reason: takeoverReason || "需要人工完成登录/MFA验证",
      status: "PENDING",
    });
  }
  for (const art of artifacts) {
    blocks.push(art.kind === "space" ? { type: "space", artifact: art } : { type: "artifact", artifact: art });
  }
  return blocks;
}

export class AgentHarness {
  private threadsByUser = new Map<string, Map<string, ThreadState>>();
  private lastTakeoverThread = new Map<string, string>();
  private browserEndpoints = new Map<string, BrowserCellEndpoint>();
  private browserTasks = new Map<string, BrowserTaskInfo[]>();
  private cdpClients = new Map<string, CDPClient>();
  private activeAborters = new Map<string, AbortController>();
  private initializedWorkspaces = new Set<string>();
  private telemetry = new Map<string, HarnessTelemetry>();
  public llm: LLMProvider;
  private workerManager?: WorkerManager;
  private eventBus?: UserEventBus;

  constructor(
    private readonly sandboxd: SandboxdClient,
    llm: LLMProvider,
    private readonly cdpProxy?: CDPProxyClient,
    private readonly scheduler?: ExternalScheduler,
    public readonly memory?: MemoryManager,
    public readonly tracking?: TrackingManager,
    eventBus?: UserEventBus,
  ) {
    this.llm = llm;
    this.eventBus = eventBus;
  }

  setWorkerManager(wm: WorkerManager): void {
    this.workerManager = wm;
  }

  setEventBus(bus: UserEventBus): void {
    this.eventBus = bus;
  }

  async isSandboxRunning(userId: string): Promise<boolean> {
    try {
      const info = await this.sandboxd.getSandbox(userId);
      return info.state === "RUNNING";
    } catch {
      return false;
    }
  }

  async appendProactiveWorkerReply(
    userId: string,
    threadId: string,
    worker: SubAgentWorker,
    activity: ActivityRun,
  ): Promise<StructuredTurn> {
    const thread = this.getOrCreateThread(userId, threadId || "main");
    const isIncognito = thread.incognito || Boolean(worker.incognito);
    const now = new Date().toISOString();
    const reply = worker.result_summary?.trim() || `后台任务「${worker.title}」已完成。`;
    const sources = worker.sources ?? [];
    const quickReplies = ["继续追问细节", "帮我整理成 Markdown 笔记"];
    const blocks: TurnContentBlock[] = [{ type: "markdown", text: reply }];
    if (sources.length > 0) {
      blocks.push({
        type: "worker_sources",
        sources,
        activity_id: activity.id,
        worker_id: worker.id,
      });
    }

    const turn: StructuredTurn = {
      id: `proactive_${crypto.randomBytes(5).toString("hex")}`,
      thread_id: thread.id,
      user_id: userId,
      user_prompt: "",
      attachments: [],
      steps: [],
      reply,
      artifacts: [],
      blocks,
      takeover_requested: false,
      provider: this.llm.name,
      model: this.llm.model,
      api_mode: this.llm.apiMode,
      created_at: now,
      completed_at: now,
      stream_lane: "main",
      proactive: true,
      activity_id: activity.id,
      worker_id: worker.id,
      sources,
      quick_replies: quickReplies,
    };

    thread.turns.push(turn);
    thread.history.push({ role: "assistant", content: reply });
    thread.updated_at = now;

    // Strictly respect Incognito isolation & Lazy MicroVM boot (never wake VM just to log an episode)
    if (this.memory && !isIncognito && (await this.isSandboxRunning(userId))) {
      await this.memory
        .appendEpisode(userId, {
          thread_id: thread.id,
          incognito: false,
          kind: "tool_verified",
          salience: 0.65,
          trust_tier: "verified_system",
          tags: ["subagent-worker", worker.profile],
          summary: `[${worker.subagent_label}] ${worker.title} -> ${reply.replace(/\s+/g, " ").slice(0, 180)}`,
          raw_excerpt: `WORKER(${worker.title}): ${reply.slice(0, 360)}`,
          tool_evidence: `sources=${sources.length}`,
          verified: true,
        })
        .catch(() => {});
    }

    this.eventBus?.publish(userId, "assistant_proactive_message", {
      thread_id: thread.id,
      turn,
      activity_id: activity.id,
      worker_id: worker.id,
      sources,
      quick_replies: quickReplies,
    });
    this.eventBus?.publish(userId, "thread_updated", {
      thread_id: thread.id,
      turn_id: turn.id,
      action: "proactive_worker_reply",
      activity_id: activity.id,
      worker_id: worker.id,
    });

    return turn;
  }

  async executeWorkerTool(
    userId: string,
    threadId: string,
    incognito: boolean,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ result: string; createdFile?: string }> {
    let createdFile: string | undefined;
    const spacesCreated: string[] = [];
    const result = await this.executeTool(
      userId,
      threadId,
      incognito,
      toolName,
      args,
      spacesCreated,
      (art) => {
        createdFile = art.path;
      },
      () => {},
      signal,
    );
    return { result, createdFile };
  }

  getIncognitoThreadIds(userId: string): Set<string> {
    const map = this.threadsByUser.get(userId);
    const set = new Set<string>();
    if (!map) return set;
    for (const t of map.values()) {
      if (t.incognito) set.add(t.id);
    }
    return set;
  }

  setLLMProvider(provider: LLMProvider): void {
    this.llm = provider;
  }

  registerTurnAbort(userId: string, threadId: string, ac: AbortController): () => void {
    const key = `${userId}:${threadId}`;
    this.activeAborters.set(key, ac);
    return () => {
      if (this.activeAborters.get(key) === ac) {
        this.activeAborters.delete(key);
      }
    };
  }

  abortTurn(userId: string, threadId?: string): boolean {
    let aborted = false;
    if (threadId) {
      const key = `${userId}:${threadId}`;
      const ac = this.activeAborters.get(key);
      if (ac) {
        ac.abort();
        this.activeAborters.delete(key);
        aborted = true;
      }
    } else {
      for (const [k, ac] of this.activeAborters.entries()) {
        if (k.startsWith(`${userId}:`)) {
          ac.abort();
          this.activeAborters.delete(k);
          aborted = true;
        }
      }
    }
    return aborted;
  }

  getBrowserTasks(userId: string): BrowserTaskInfo[] {
    return [...(this.browserTasks.get(userId) ?? [])];
  }

  getActiveBrowserTask(userId: string): BrowserTaskInfo | null {
    const list = this.browserTasks.get(userId) ?? [];
    return list.find((t) => t.status === "needs_you" || t.status === "working") ?? list[0] ?? null;
  }

  private upsertBrowserTask(
    userId: string,
    patch: Partial<BrowserTaskInfo> & { status: BrowserTaskInfo["status"] },
  ): BrowserTaskInfo {
    let list = this.browserTasks.get(userId);
    if (!list) {
      list = [];
      this.browserTasks.set(userId, list);
    }
    const existing = list[0];
    const now = new Date().toISOString();
    const url = patch.url ?? existing?.url ?? "";
    let domain = patch.domain ?? "";
    if (!domain && url && url !== "about:blank") {
      try {
        domain = new URL(url).host;
      } catch {}
    }
    if (!domain) {
      domain = existing?.domain ?? "";
    }
    if (existing && (existing.status === "working" || existing.status === "needs_you" || patch.id === existing.id)) {
      Object.assign(existing, {
        ...patch,
        url,
        domain,
        updated_at: now,
      });
      return existing;
    }
    const created: BrowserTaskInfo = {
      id: patch.id ?? `btask_${crypto.randomBytes(4).toString("hex")}`,
      title: patch.title ?? (domain ? `浏览 ${domain}` : "云端浏览器会话"),
      url,
      domain,
      status: patch.status,
      reason: patch.reason,
      thread_id: patch.thread_id,
      thumbnail_b64: patch.thumbnail_b64,
      updated_at: now,
    };
    list.unshift(created);
    if (list.length > 10) list.length = 10;
    return created;
  }

  stopBrowserTask(userId: string): BrowserTaskInfo | null {
    const list = this.browserTasks.get(userId);
    if (!list || list.length === 0) return null;
    const active = list.find((t) => t.status === "working" || t.status === "needs_you") ?? list[0];
    active.status = "completed";
    active.reason = "已由用户停止";
    active.updated_at = new Date().toISOString();
    return active;
  }

  async navigateBrowser(
    userId: string,
    action: "goto" | "back" | "forward" | "reload",
    targetUrl?: string,
  ): Promise<{ ok: boolean; url?: string; title?: string; blocked_by_takeover?: boolean; error?: string }> {
    try {
      const cdp = await this.getOrConnectCDP(userId);
      if (action === "goto" && targetUrl) {
        const normalized = /^https?:\/\//i.test(targetUrl) ? targetUrl : `https://${targetUrl}`;
        await cdp.navigate(normalized);
      } else if (action === "back") {
        await cdp.send("Runtime.evaluate", { expression: "history.back()", returnByValue: true });
        await new Promise((r) => setTimeout(r, 350));
      } else if (action === "forward") {
        await cdp.send("Runtime.evaluate", { expression: "history.forward()", returnByValue: true });
        await new Promise((r) => setTimeout(r, 350));
      } else if (action === "reload") {
        await cdp.send("Page.reload", {});
        await cdp.waitForLoad(5000);
      }
      const snap = await cdp.getPageSnapshot();
      let thumb = "";
      try {
        thumb = await cdp.screenshotBase64();
      } catch {}
      this.upsertBrowserTask(userId, {
        title: snap.title || "云端浏览器会话",
        url: snap.url,
        status: "working",
        ...(thumb ? { thumbnail_b64: thumb } : {}),
      });
      return { ok: true, url: snap.url, title: snap.title };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("-32099") || msg.includes("CONTROL_OWNED_BY_HUMAN")) {
        return {
          ok: false,
          blocked_by_takeover: true,
          error: "当前处于人工接管模式（CDP 已锁定保护），请直接在实时画面中操作浏览器。",
        };
      }
      return { ok: false, error: msg };
    }
  }

  async deleteFile(userId: string, filePath: string): Promise<{ ok: boolean; path: string }> {
    const clean = validateSandboxFilePath(filePath, ["/home/agent/workspace", "/home/agent/spaces"]);
    if (clean === "/home/agent/workspace" || clean === "/home/agent/spaces") {
      throw new HttpError(400, "Cannot delete root workspace/spaces directory");
    }
    await this.ensureWorkspaceBootstrapped(userId);
    const quoted = `'${clean.replace(/'/g, "'\\''")}'`;
    const res = await this.sandboxd.exec(userId, { shell: true, cmd: `rm -f ${quoted}` });
    if (res.exit_code !== 0) {
      throw new Error(res.stderr || `Failed to delete ${clean}`);
    }
    return { ok: true, path: clean };
  }

  async listSpaces(userId: string): Promise<SpaceRecord[]> {
    await this.ensureWorkspaceBootstrapped(userId);
    await this.sandboxd.exec(userId, { shell: true, cmd: "mkdir -p /home/agent/spaces /home/agent/workspace/spaces" });
    const [primary, secondary] = await Promise.all([
      this.sandboxd.listDir(userId, "/home/agent/spaces").catch(() => ({ entries: [] })),
      this.sandboxd.listDir(userId, "/home/agent/workspace/spaces").catch(() => ({ entries: [] })),
    ]);
    const map = new Map<string, SpaceRecord>();
    const addEntries = (dir: string, entries: Array<{ name: string; is_dir: boolean; size: number }>) => {
      for (const e of entries) {
        if (e.is_dir) continue;
        if (!/\.(html|htm|md|markdown)$/i.test(e.name)) continue;
        const format: "html" | "md" = /\.html?$/i.test(e.name) ? "html" : "md";
        const baseName = e.name.replace(/\.(html?|md|markdown)$/i, "");
        if (!map.has(e.name)) {
          map.set(e.name, {
            id: e.name,
            name: baseName,
            filename: e.name,
            path: `${dir}/${e.name}`,
            format,
            preview_url: `/spaces/${encodeURIComponent(userId)}/${encodeURIComponent(e.name)}`,
            size: e.size,
          });
        }
      }
    };
    addEntries("/home/agent/spaces", primary.entries);
    addEntries("/home/agent/workspace/spaces", secondary.entries);
    return [...map.values()];
  }

  async createSpace(
    userId: string,
    rawName: string,
    content: string,
    format: "html" | "md" = "html",
  ): Promise<SpaceRecord> {
    await this.ensureWorkspaceBootstrapped(userId);
    await this.sandboxd.exec(userId, { shell: true, cmd: "mkdir -p /home/agent/spaces /home/agent/workspace/spaces" });
    const cleanBase = rawName
      .trim()
      .replace(/\.(html?|md|markdown)$/i, "")
      .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || `space-${Date.now()}`;
    const ext = format === "md" ? ".md" : ".html";
    const filename = `${cleanBase}${ext}`;
    const fullPath = `/home/agent/spaces/${filename}`;
    const body =
      content.trim() ||
      (format === "html"
        ? `<!doctype html><html><head><meta charset="utf-8"><title>${cleanBase}</title><style>body{margin:0;padding:28px;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;background:#fcfcfc;color:#111112}.card{max-width:680px;margin:0 auto;background:#fff;border:1px solid rgba(0,0,0,.08);border-radius:18px;padding:24px}</style></head><body><div class="card"><h1>${cleanBase}</h1><p>持久化企业 Space 空间已创建于隔离云电脑中。</p></div></body></html>`
        : `# ${cleanBase}\n\n持久化企业 Space 空间已创建于隔离云电脑中。\n`);
    const written = await this.sandboxd.writeFile(userId, fullPath, body);
    // Mirror into /home/agent/workspace/spaces for workspace visibility
    await this.sandboxd.writeFile(userId, `/home/agent/workspace/spaces/${filename}`, body).catch(() => {});
    return {
      id: filename,
      name: cleanBase,
      filename,
      path: fullPath,
      format,
      preview_url: `/spaces/${encodeURIComponent(userId)}/${encodeURIComponent(filename)}`,
      size: written.written,
      updated_at: new Date().toISOString(),
    };
  }

  private ensureUserThreads(userId: string): Map<string, ThreadState> {
    let map = this.threadsByUser.get(userId);
    if (!map) {
      map = new Map<string, ThreadState>();
      const now = new Date().toISOString();
      map.set("main", {
        id: "main",
        user_id: userId,
        title: "主对话",
        is_main: true,
        incognito: false,
        pinned: true,
        archived: false,
        unread_count: 0,
        created_at: now,
        updated_at: now,
        history: [{ role: "system", content: AGENT_SYSTEM_PROMPT }],
        turns: [],
      });
      this.threadsByUser.set(userId, map);
    }
    return map;
  }

  private getOrCreateThread(userId: string, threadId: string): ThreadState {
    const map = this.ensureUserThreads(userId);
    const id = threadId || "main";
    let t = map.get(id);
    if (!t) {
      const now = new Date().toISOString();
      t = {
        id,
        user_id: userId,
        title: id === "main" ? "主对话" : `子对话`,
        is_main: id === "main",
        incognito: false,
        pinned: id === "main",
        archived: false,
        unread_count: 0,
        created_at: now,
        updated_at: now,
        history: [{ role: "system", content: AGENT_SYSTEM_PROMPT }],
        turns: [],
      };
      map.set(id, t);
    }
    return t;
  }

  private toThreadSummary(t: ThreadState): ThreadSummary {
    return {
      id: t.id,
      user_id: t.user_id,
      title: t.title,
      is_main: t.is_main,
      incognito: t.incognito,
      pinned: t.pinned,
      archived: t.archived,
      unread_count: t.unread_count,
      created_at: t.created_at,
      updated_at: t.updated_at,
      message_count: t.turns.length,
      ...(this.memory ? { working_context: this.memory.getWorkingContextStats(t.user_id, t.id, t.history) } : {}),
    };
  }

  listThreads(userId: string, includeArchived = false): ThreadSummary[] {
    const map = this.ensureUserThreads(userId);
    let all = [...map.values()];
    if (!includeArchived) {
      all = all.filter((t) => t.is_main || !t.archived);
    }
    all.sort((a, b) => {
      if (a.is_main && !b.is_main) return -1;
      if (!a.is_main && b.is_main) return 1;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updated_at.localeCompare(a.updated_at);
    });
    return all.map((t) => this.toThreadSummary(t));
  }

  createThread(userId: string, title?: string, opts?: { incognito?: boolean }): ThreadSummary {
    const map = this.ensureUserThreads(userId);
    const sideCount = [...map.values()].filter((t) => !t.is_main).length + 1;
    const incognito = Boolean(opts?.incognito);
    const id = `${incognito ? "incog" : "side"}_${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();
    const rec: ThreadState = {
      id,
      user_id: userId,
      title: title?.trim() || (incognito ? `无痕对话 #${sideCount}` : `子对话 #${sideCount}`),
      is_main: false,
      incognito,
      pinned: false,
      archived: false,
      unread_count: 0,
      created_at: now,
      updated_at: now,
      history: [{ role: "system", content: AGENT_SYSTEM_PROMPT }],
      turns: [],
    };
    map.set(id, rec);
    return this.toThreadSummary(rec);
  }

  compactThread(
    userId: string,
    threadId = "main",
    mode: "compact" | "reset_handoff" = "compact",
  ): {
    result: CompactionResult;
    working_context: WorkingContextStats;
    turn: StructuredTurn | null;
  } {
    const thread = this.getOrCreateThread(userId, threadId);
    const result = compactConversationHistory(thread.history, mode);
    if (!result.compacted) {
      const stats = this.memory
        ? this.memory.getWorkingContextStats(userId, threadId, thread.history)
        : {
            thread_id: threadId,
            working_tokens: result.tokens_after,
            budget_tokens: 32_000,
            compact_threshold_tokens: 16_000,
            compaction_count: 0,
            masked_tool_outputs: 0,
          };
      return { result, working_context: stats, turn: null };
    }

    thread.history = result.compacted_history;
    const stats = this.memory
      ? this.memory.recordCompaction(userId, threadId, result)
      : {
          thread_id: threadId,
          working_tokens: result.tokens_after,
          budget_tokens: 32_000,
          compact_threshold_tokens: 16_000,
          compaction_count: 1,
          masked_tool_outputs: 0,
          last_compacted_at: new Date().toISOString(),
          last_compaction_summary: result.summary,
        };

    const now = new Date().toISOString();
    const dividerTurn: StructuredTurn = {
      id: `compact_${crypto.randomBytes(4).toString("hex")}`,
      thread_id: thread.id,
      user_id: userId,
      user_prompt: mode === "reset_handoff" ? "/compact reset_handoff" : "/compact",
      attachments: [],
      steps: [],
      reply: `已压缩早期对话上下文 · 保留关键决策与文件状态（${result.tokens_before} → ${result.tokens_after} tokens，压缩 ${result.messages_compacted} 条历史消息）`,
      artifacts: [],
      blocks: [
        {
          type: "compaction_divider",
          mode,
          tokens_before: result.tokens_before,
          tokens_after: result.tokens_after,
          messages_compacted: result.messages_compacted,
          summary: result.summary,
        },
      ],
      takeover_requested: false,
      provider: this.llm.name,
      model: this.llm.model,
      created_at: now,
      completed_at: now,
    };
    thread.turns.push(dividerTurn);
    thread.updated_at = now;
    return { result, working_context: stats, turn: dividerTurn };
  }

  appendOutboxNotice(userId: string, notice: { source: string; title: string; message: string }): StructuredTurn {
    const thread = this.getOrCreateThread(userId, "main");
    const now = new Date().toISOString();
    const turn: StructuredTurn = {
      id: `outbox_${crypto.randomBytes(4).toString("hex")}`,
      thread_id: "main",
      user_id: userId,
      user_prompt: `[后台监测通知] ${notice.title}`,
      attachments: [],
      steps: [],
      reply: `**${notice.title}**\n\n${notice.message}`,
      artifacts: [],
      blocks: [{ type: "outbox_notice", source: notice.source, title: notice.title, message: notice.message }],
      takeover_requested: false,
      provider: "outbox",
      model: "quiet-outbox",
      created_at: now,
      completed_at: now,
    };
    thread.turns.push(turn);
    thread.updated_at = now;
    return turn;
  }

  updateThread(
    userId: string,
    threadId: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean; unread_count?: number },
  ): ThreadSummary | null {
    const map = this.ensureUserThreads(userId);
    const t = map.get(threadId);
    if (!t) return null;
    if (typeof patch.title === "string" && patch.title.trim()) {
      t.title = patch.title.trim();
    }
    if (typeof patch.pinned === "boolean" && !t.is_main) {
      t.pinned = patch.pinned;
    }
    if (typeof patch.archived === "boolean" && !t.is_main) {
      t.archived = patch.archived;
      if (patch.archived) t.pinned = false;
    }
    if (typeof patch.unread_count === "number" && patch.unread_count >= 0) {
      t.unread_count = patch.unread_count;
    }
    t.updated_at = new Date().toISOString();
    return this.toThreadSummary(t);
  }

  deleteThread(userId: string, threadId: string): boolean {
    if (threadId === "main") return false;
    const map = this.ensureUserThreads(userId);
    return map.delete(threadId);
  }

  getThreadSummary(userId: string, threadId = "main"): ThreadSummary {
    return this.toThreadSummary(this.getOrCreateThread(userId, threadId));
  }

  getThreadTurns(userId: string, threadId = "main"): StructuredTurn[] {
    return this.getOrCreateThread(userId, threadId).turns;
  }

  getHistory(userId: string, threadId = "main"): ChatMessage[] {
    return this.getOrCreateThread(userId, threadId).history;
  }

  getTelemetry(userId: string): HarnessTelemetry {
    const existing = this.telemetry.get(userId);
    if (existing) {
      return {
        ...existing,
        response_ids: [...existing.response_ids],
        usage: { ...existing.usage },
        tool_calls_executed: [...existing.tool_calls_executed],
      };
    }
    return {
      llm_provider: this.llm.name,
      llm_model: this.llm.model,
      llm_api_mode: this.llm.apiMode ?? this.llm.name,
      turns_executed: 0,
      response_ids: [],
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      total_tokens: 0,
      tool_calls_executed: [],
    };
  }

  private getOrCreateTelemetry(userId: string): HarnessTelemetry {
    let rec = this.telemetry.get(userId);
    if (!rec) {
      rec = {
        llm_provider: this.llm.name,
        llm_model: this.llm.model,
        llm_api_mode: this.llm.apiMode ?? this.llm.name,
        turns_executed: 0,
        response_ids: [],
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        total_tokens: 0,
        tool_calls_executed: [],
      };
      this.telemetry.set(userId, rec);
    }
    return rec;
  }

  getBrowserEndpoint(userId: string): BrowserCellEndpoint | undefined {
    return this.browserEndpoints.get(userId);
  }

  async ensureWorkspaceBootstrapped(userId: string, onStatus?: (msg: string) => void): Promise<void> {
    this.scheduler?.cancelIdleSuspend(userId);
    let needsCreate = false;
    let needsResume = false;
    try {
      const info = await this.sandboxd.getSandbox(userId);
      if (info.state !== "RUNNING") {
        needsResume = true;
      }
    } catch {
      needsCreate = true;
    }

    if (needsCreate) {
      onStatus?.("正在启动专属云电脑…");
      await this.sandboxd.createSandbox({ sandbox_id: userId, user_id: userId, vcpus: 2, memory_mib: 1024 });
    } else if (needsResume) {
      onStatus?.("正在唤醒云电脑…");
      await this.sandboxd.resumeSandbox(userId);
    }

    if (this.initializedWorkspaces.has(userId)) return;

    if (this.memory) {
      await this.memory.ensureMemoryLayout(userId);
    } else {
      const soulCheck = await this.sandboxd.exec(userId, {
        shell: true,
        cmd: "test -f /home/agent/SOUL.md && echo OK || echo MISSING",
      });
      if (soulCheck.stdout.trim() !== "OK") {
        await this.sandboxd.writeFile(
          userId,
          "/home/agent/SOUL.md",
          `# Enterprise Personal Agent (${userId})\n\nYou operate inside a dedicated hardware-isolated Linux cloud computer for ${userId}.\n`,
        );
        await this.sandboxd.writeFile(
          userId,
          "/home/agent/MEMORY.md",
          `# Long-Term Memory (${userId})\n\n- Workspace initialized at ${new Date().toISOString()}\n`,
        );
      }
    }
    this.initializedWorkspaces.add(userId);
  }

  async ensureBrowserStarted(userId: string, restart = false): Promise<BrowserCellEndpoint> {
    await this.ensureWorkspaceBootstrapped(userId);
    const ep = restart
      ? await this.sandboxd.restartBrowserCell(userId)
      : await this.sandboxd.startBrowserCell(userId);
    this.browserEndpoints.set(userId, ep);
    if (this.cdpProxy) {
      await this.cdpProxy.setUpstream(ep.cdp_bridge_addr, ep.vnc_bridge_addr);
    }
    const prev = this.cdpClients.get(userId);
    if (prev) {
      await prev.close();
      this.cdpClients.delete(userId);
    }
    if ((this.browserTasks.get(userId) ?? []).length === 0) {
      this.upsertBrowserTask(userId, {
        title: "云端浏览器会话",
        url: "about:blank",
        domain: "cloud-browser",
        status: "working",
      });
    }
    return ep;
  }

  async getOrConnectCDP(userId: string): Promise<CDPClient> {
    const existing = this.cdpClients.get(userId);
    if (existing && existing.isOpen) return existing;
    if (!this.cdpProxy) {
      throw new Error("cdp-proxy client not configured in AgentHarness");
    }
    if (!this.browserEndpoints.has(userId)) {
      await this.ensureBrowserStarted(userId, false);
    }
    const target = await discoverPageTarget(this.cdpProxy.baseUrl);
    if (!target.webSocketDebuggerUrl) {
      throw new Error("CDP page target missing webSocketDebuggerUrl");
    }
    const client = new CDPClient(target.webSocketDebuggerUrl);
    await client.connect();
    this.cdpClients.set(userId, client);
    return client;
  }

  async requestTakeover(userId: string, reason: string, threadId?: string): Promise<{ mode: string; reason: string }> {
    if (!this.cdpProxy) {
      throw new Error("cdp-proxy not configured");
    }
    if (threadId) {
      this.lastTakeoverThread.set(userId, threadId);
    }
    await this.cdpProxy.setMode("PAUSING_AGENT");
    await new Promise((r) => setTimeout(r, 150));
    await this.cdpProxy.setMode("HUMAN_TAKEOVER");
    this.upsertBrowserTask(userId, {
      status: "needs_you",
      reason,
      thread_id: threadId ?? this.lastTakeoverThread.get(userId),
    });
    return { mode: "HUMAN_TAKEOVER", reason };
  }

  /**
   * Dual-Plane Handback:
   * HUMAN_TAKEOVER -> SYNCING_STATE (RFB modifier keyUp + pointer release sent by cdp-proxy)
   * -> reconcile active tab -> settle wait -> capture fresh AXTree + screenshot
   * -> prune stale failed pre-takeover retries -> inject HUMAN_TAKEOVER_COMPLETED
   * -> AGENT_ACTIVE.
   */
  async handbackToAgent(userId: string, threadId?: string): Promise<HandbackResult> {
    if (!this.cdpProxy) {
      throw new Error("cdp-proxy not configured");
    }
    await this.cdpProxy.setMode("SYNCING_STATE");
    const stateDuringSync = await this.cdpProxy.getState();

    const target = await discoverPageTarget(this.cdpProxy.baseUrl);
    const oldClient = this.cdpClients.get(userId);
    if (oldClient) {
      await oldClient.close();
      this.cdpClients.delete(userId);
    }

    await this.cdpProxy.setMode("AGENT_ACTIVE");

    const client = new CDPClient(target.webSocketDebuggerUrl!);
    await client.connect();
    this.cdpClients.set(userId, client);

    await client.waitForLoad(4000);
    const snap = await client.getPageSnapshot();
    const shotB64 = await client.screenshotBase64();
    this.upsertBrowserTask(userId, {
      title: snap.title || "云端浏览器会话",
      url: snap.url,
      status: "working",
      reason: "人工接管已完成，Agent 正在继续执行",
      thumbnail_b64: shotB64 || undefined,
    });

    const targetThreadId = threadId ?? this.lastTakeoverThread.get(userId) ?? "main";
    const thread = this.getOrCreateThread(userId, targetThreadId);
    const hist = thread.history;
    const beforeLen = hist.length;
    const prunedCallIds = new Set<string>();
    for (const m of hist) {
      if (m.role === "tool" && m.content.includes("CONTROL_OWNED_BY_HUMAN") && m.tool_call_id) {
        prunedCallIds.add(m.tool_call_id);
      }
    }
    const pruned: ChatMessage[] = [];
    for (const m of hist) {
      if (m.role === "tool" && m.tool_call_id && prunedCallIds.has(m.tool_call_id)) {
        continue;
      }
      if (m.role === "assistant" && prunedCallIds.size > 0) {
        const nextCalls = m.tool_calls?.filter((tc) => !prunedCallIds.has(tc.id));
        const nextRaw = m.raw_output_items?.filter(
          (item) => !(item.type === "function_call" && prunedCallIds.has(String(item.call_id ?? item.id ?? ""))),
        );
        if (!m.content && (!nextCalls || nextCalls.length === 0) && (!nextRaw || nextRaw.length === 0)) {
          continue;
        }
        pruned.push({
          ...m,
          ...(m.tool_calls ? { tool_calls: nextCalls } : {}),
          ...(m.raw_output_items ? { raw_output_items: nextRaw } : {}),
        });
        continue;
      }
      pruned.push(m);
    }
    const prunedCount = beforeLen - pruned.length;
    const observation = `HUMAN_TAKEOVER_COMPLETED url=${snap.url} title="${snap.title}" ax_nodes=${snap.axNodeCount}`;
    pruned.push({ role: "system", content: observation });
    thread.history = pruned;

    // Mark any prior pending takeover block in this thread as completed
    for (const t of thread.turns) {
      for (const b of t.blocks) {
        if (b.type === "takeover" && b.status === "PENDING") {
          b.status = "COMPLETED";
        }
      }
    }
    thread.updated_at = new Date().toISOString();

    return {
      mode: "AGENT_ACTIVE",
      active_tab_url: snap.url,
      active_tab_title: snap.title,
      ax_node_count: snap.axNodeCount,
      screenshot_bytes: Buffer.from(shotB64, "base64").length,
      modifier_resets_sent: stateDuringSync.modifier_resets_sent,
      pruned_messages: prunedCount,
      observation,
    };
  }

  async runTurn(userId: string, prompt: string, maxSteps = 12): Promise<AgentTurnResult> {
    return this.runTurnInThread(userId, "main", prompt, { maxSteps });
  }

  async runTurnInThread(
    userId: string,
    threadId: string,
    prompt: string,
    opts?: {
      attachments?: string[];
      maxSteps?: number;
      signal?: AbortSignal;
      onEvent?: (evt: TurnStreamEvent) => void;
    },
  ): Promise<AgentTurnResult> {
    const maxSteps = opts?.maxSteps ?? 12;
    const attachments = opts?.attachments ?? [];
    const emit = (evt: TurnStreamEvent) => opts?.onEvent?.(evt);
    const createdAt = new Date().toISOString();

    // Stage 8 Lazy MicroVM Boot: DO NOT boot the user's MicroVM upfront!
    // Pure chat, worker orchestration, and lightweight web_search/web_fetch never need a VM boot.
    // VM-dependent tools lazily call ensureWorkspaceBootstrapped() inside executeTool().

    const thread = this.getOrCreateThread(userId, threadId);
    // Auto-compact working memory if token budget threshold is exceeded
    if (
      this.memory &&
      estimateHistoryTokens(thread.history) > this.memory.compactThresholdTokens &&
      thread.history.length > 6
    ) {
      this.compactThread(userId, thread.id, "compact");
    }

    const activeHistory = thread.history;
    const promptWithAttachments =
      attachments.length > 0 && !prompt.includes(attachments[0])
        ? `${prompt}\n\n[已上传工作区文件: ${attachments.map((a) => `/home/agent/workspace/${a}`).join(", ")}]`
        : prompt;
    activeHistory.push({ role: "user", content: promptWithAttachments });

    // Load capped top-tier memory context ONLY if VM is already running (zero eager VM boot!)
    const vmAlreadyRunning = this.memory ? await this.isSandboxRunning(userId) : false;
    const memoryContextBlock =
      this.memory && vmAlreadyRunning
        ? await this.memory.buildPromptMemoryContext(userId, thread.id, thread.incognito)
        : "";

    // Auto-title Side Chat on first user message if it still has a generic default title
    if (!thread.is_main && thread.turns.length === 0 && /^(支线对话|子对话)/.test(thread.title) && prompt.trim()) {
      const clean = prompt.trim().replace(/\s+/g, " ");
      thread.title = clean.length > 20 ? `${clean.slice(0, 20)}…` : clean;
    }

    const telemetry = this.getOrCreateTelemetry(userId);
    telemetry.turns_executed += 1;
    const turnNumber = telemetry.turns_executed;

    const traces: TurnToolTrace[] = [];
    const steps: TurnStep[] = [];
    const artifacts: TurnArtifact[] = [];
    const seenArtifacts = new Set<string>();
    const spacesCreated: string[] = [];
    const responseIds: string[] = [];
    const turnUsage: LLMUsage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
    let apiMode: string | undefined = this.llm.apiMode;
    let takeoverRequested = false;
    let takeoverReason: string | undefined;
    let spawnedActivityId: string | undefined;
    let spawnedWorkerId: string | undefined;
    let finalReply = "";
    let aborted = false;

    const recordArtifact = (art: TurnArtifact) => {
      const key = `${art.kind}:${art.path}`;
      if (seenArtifacts.has(key)) return;
      seenArtifacts.add(key);
      artifacts.push(art);
      emit({ event: "artifact", data: art });
    };

    for (let i = 0; i < maxSteps; i++) {
      if (opts?.signal?.aborted) {
        aborted = true;
        finalReply = finalReply || "已停止当前生成任务。";
        break;
      }

      emit({ event: "status", data: { message: "正在思考…" } });
      let resp;
      try {
        // Apply observation masking / stale tool-result clearing before sending to LLM
        const masked = buildMaskedPromptHistory(activeHistory, 3);
        if (this.memory && masked.maskedCount > 0) {
          this.memory.recordMasking(userId, thread.id, masked.maskedCount);
        }
        const promptMessages: ChatMessage[] = memoryContextBlock
          ? [masked.messages[0], { role: "system", content: memoryContextBlock }, ...masked.messages.slice(1)]
          : masked.messages;
        resp = await this.llm.complete(promptMessages, AGENT_TOOLS, {
          signal: opts?.signal,
          reasoningEffort: "low",
        });
      } catch (err) {
        if (opts?.signal?.aborted) {
          aborted = true;
          finalReply = finalReply || "已停止当前生成任务。";
          break;
        }
        throw err;
      }

      if (resp.api_mode) {
        apiMode = resp.api_mode;
        telemetry.llm_api_mode = resp.api_mode;
      }
      if (resp.response_id) {
        responseIds.push(resp.response_id);
        telemetry.response_ids.push(resp.response_id);
      }
      if (resp.usage) {
        turnUsage.input_tokens += resp.usage.input_tokens;
        turnUsage.output_tokens += resp.usage.output_tokens;
        turnUsage.total_tokens += resp.usage.total_tokens;
        telemetry.usage.input_tokens += resp.usage.input_tokens;
        telemetry.usage.output_tokens += resp.usage.output_tokens;
        telemetry.usage.total_tokens += resp.usage.total_tokens;
        telemetry.total_tokens = telemetry.usage.total_tokens;
      }

      if (resp.tool_calls.length === 0) {
        finalReply = resp.content;
        activeHistory.push({
          role: "assistant",
          content: finalReply,
          ...(resp.raw_output_items ? { raw_output_items: resp.raw_output_items } : {}),
        });
        break;
      }

      activeHistory.push({
        role: "assistant",
        content: resp.content,
        tool_calls: resp.tool_calls,
        ...(resp.raw_output_items ? { raw_output_items: resp.raw_output_items } : {}),
      });

      for (const tc of resp.tool_calls) {
        if (opts?.signal?.aborted) {
          aborted = true;
          break;
        }
        const stepId = `step_${steps.length + 1}_${crypto.randomBytes(3).toString("hex")}`;
        const label = describeToolStep(tc.name, tc.arguments);
        emit({ event: "tool_start", data: { step_id: stepId, tool: tc.name, label, args: tc.arguments } });

        const stepStart = Date.now();
        const resultStr = await this.executeTool(
          userId,
          thread.id,
          thread.incognito,
          tc.name,
          tc.arguments,
          spacesCreated,
          recordArtifact,
          (reason) => {
            takeoverRequested = true;
            takeoverReason = reason;
            emit({ event: "takeover_required", data: { reason } });
          },
          opts?.signal,
        );
        const durationMs = Date.now() - stepStart;
        const { ok, summary } = summarizeToolResult(tc.name, resultStr);
        if (tc.name === "spawn_worker") {
          try {
            const parsedSpawn = JSON.parse(resultStr) as { activity_id?: string; worker_id?: string };
            if (parsedSpawn.activity_id) spawnedActivityId = parsedSpawn.activity_id;
            if (parsedSpawn.worker_id) spawnedWorkerId = parsedSpawn.worker_id;
          } catch {}
        }

        const stepObj: TurnStep = {
          step_id: stepId,
          tool: tc.name,
          label,
          args: tc.arguments,
          ok,
          summary,
          result: resultStr,
          duration_ms: durationMs,
        };
        steps.push(stepObj);
        traces.push({ tool: tc.name, args: tc.arguments, result: resultStr });
        telemetry.tool_calls_executed.push({ turn: turnNumber, tool: tc.name, args: tc.arguments });
        activeHistory.push({ role: "tool", tool_call_id: tc.id, name: tc.name, content: resultStr });

        emit({
          event: "tool_end",
          data: {
            step_id: stepId,
            tool: tc.name,
            label,
            ok,
            summary,
            result: resultStr,
            duration_ms: durationMs,
          },
        });
      }

      if (aborted) {
        finalReply = finalReply || "已停止当前生成任务。";
        break;
      }

      if (takeoverRequested) {
        finalReply = `已暂停浏览器自动操作，等待你完成人工接管：${takeoverReason}`;
        activeHistory.push({ role: "assistant", content: finalReply });
        break;
      }
    }

    const completedAt = new Date().toISOString();
    const turnId = `turn_${crypto.randomBytes(5).toString("hex")}`;
    const blocks = buildContentBlocks(steps, finalReply, artifacts, takeoverRequested, takeoverReason);
    const structuredTurn: StructuredTurn = {
      id: turnId,
      thread_id: thread.id,
      user_id: userId,
      user_prompt: prompt,
      attachments,
      steps,
      reply: finalReply,
      artifacts,
      blocks,
      takeover_requested: takeoverRequested,
      takeover_reason: takeoverReason,
      provider: this.llm.name,
      model: this.llm.model,
      api_mode: apiMode,
      created_at: createdAt,
      completed_at: completedAt,
      stream_lane: "main",
      ...(spawnedActivityId ? { activity_id: spawnedActivityId } : {}),
      ...(spawnedWorkerId ? { worker_id: spawnedWorkerId } : {}),
      ...(aborted ? { aborted: true } : {}),
    };

    if (!takeoverRequested && steps.some((s) => s.tool.startsWith("browser_"))) {
      const active = this.getActiveBrowserTask(userId);
      if (active && active.status === "working") {
        this.upsertBrowserTask(userId, {
          id: active.id,
          status: "completed",
        });
      }
    }

    thread.turns.push(structuredTurn);
    thread.updated_at = completedAt;

    // Append episodic trace for Dreaming replay — STRICTLY SKIPPED for Incognito threads & COLD VMs (lazy boot)!
    if (this.memory && !thread.incognito && !aborted && (await this.isSandboxRunning(userId))) {
      const toolSummary = steps.length > 0 ? steps.map((s) => `${s.tool}:${s.summary}`).join("; ").slice(0, 260) : undefined;
      await this.memory
        .appendEpisode(userId, {
          thread_id: thread.id,
          incognito: false,
          kind: steps.length > 0 ? "tool_verified" : "turn",
          salience: steps.length > 0 ? 0.68 : 0.45,
          trust_tier: "user_explicit",
          tags: [thread.is_main ? "main-session" : "side-chat", ...(steps.length > 0 ? [steps[0].tool] : [])],
          summary: `${prompt.trim().slice(0, 140)} -> ${finalReply.trim().replace(/\s+/g, " ").slice(0, 160)}`,
          raw_excerpt: `USER: ${prompt.slice(0, 300)}\nASSISTANT: ${finalReply.slice(0, 300)}`,
          tool_evidence: toolSummary,
          verified: steps.some((s) => s.ok),
        })
        .catch(() => {});
    }

    emit({ event: "done", data: { turn: structuredTurn } });

    return {
      user_id: userId,
      thread_id: thread.id,
      turn_id: turnId,
      reply: finalReply,
      provider: this.llm.name,
      model: this.llm.model,
      api_mode: apiMode,
      response_ids: responseIds,
      usage: turnUsage,
      tool_traces: traces,
      steps,
      artifacts,
      blocks,
      takeover_requested: takeoverRequested,
      takeover_reason: takeoverReason,
      spaces_created: spacesCreated,
      aborted,
      turn: structuredTurn,
    };
  }

  private async executeTool(
    userId: string,
    threadId: string,
    incognito: boolean,
    toolName: string,
    args: Record<string, unknown>,
    spacesCreated: string[],
    recordArtifact: (art: TurnArtifact) => void,
    onTakeover: (reason: string) => void,
    signal?: AbortSignal,
  ): Promise<string> {
    try {
      if (signal?.aborted) {
        return JSON.stringify({ error: "Request aborted" });
      }
      // Lazy MicroVM Boot: ONLY boot/resume the MicroVM when a VM-dependent tool is actually invoked!
      const VM_TOOLS = new Set([
        "shell_exec",
        "read_file",
        "write_file",
        "list_files",
        "create_space_preview",
        "browser_navigate",
        "browser_snapshot",
        "browser_click",
        "browser_type",
        "memory_read",
        "memory_write",
        "memory_search",
        "memory_tag_salience",
        "memory_forget",
      ]);
      if (VM_TOOLS.has(toolName)) {
        await this.ensureWorkspaceBootstrapped(userId);
      }

      switch (toolName) {
        case "spawn_worker": {
          if (!this.workerManager) return JSON.stringify({ ok: false, error: "worker manager not configured" });
          const { worker, activity } = this.workerManager.spawnWorker({
            userId,
            threadId,
            incognito,
            title: String(args.title ?? "后台调研任务"),
            goal: String(args.goal ?? args.title ?? ""),
            profile: (args.profile as WorkerProfile | undefined) ?? "research",
            initialQueries: Array.isArray(args.initial_queries) ? args.initial_queries.map(String) : undefined,
          });
          return JSON.stringify({
            ok: true,
            worker_id: worker.id,
            activity_id: activity.id,
            subagent_label: worker.subagent_label,
            title: worker.title,
            status: worker.status,
          });
        }
        case "list_workers": {
          if (!this.workerManager) return JSON.stringify({ workers: [] });
          const includeCompleted = Boolean(args.include_completed);
          const list = this.workerManager.listWorkers(userId, { includeCompleted });
          const nowMs = Date.now();
          return JSON.stringify({
            workers: list.map((w) => ({
              id: w.id,
              activity_id: w.activity_id,
              subagent_label: w.subagent_label,
              title: w.title,
              status: w.status,
              current_subtitle: w.current_subtitle,
              steps_count: w.steps.length,
              recent_steps: w.steps.slice(-3).map((s) => s.title),
              sources_count: w.sources.length,
              elapsed_seconds: Math.max(0, Math.round((nowMs - new Date(w.started_at).getTime()) / 1000)),
            })),
          });
        }
        case "get_worker_status": {
          if (!this.workerManager) return JSON.stringify({ error: "worker manager not configured" });
          const w = this.workerManager.getWorkerForUser(userId, String(args.worker_id ?? ""));
          if (!w) return JSON.stringify({ error: `Worker ${String(args.worker_id ?? "")} not found` });
          return JSON.stringify(w);
        }
        case "steer_worker": {
          if (!this.workerManager) return JSON.stringify({ error: "worker manager not configured" });
          const res = this.workerManager.steerWorker(
            userId,
            String(args.worker_id ?? ""),
            String(args.instruction ?? ""),
          );
          return JSON.stringify({
            ok: true,
            worker_id: res.worker.id,
            activity_id: res.activity.id,
            status: res.worker.status,
            current_subtitle: res.worker.current_subtitle,
          });
        }
        case "stop_worker": {
          if (!this.workerManager) return JSON.stringify({ error: "worker manager not configured" });
          const res = this.workerManager.stopWorker(
            userId,
            String(args.worker_id ?? ""),
            args.reason ? String(args.reason) : undefined,
          );
          return JSON.stringify({
            ok: true,
            worker_id: res.worker.id,
            activity_id: res.activity.id,
            status: res.worker.status,
          });
        }
        case "web_fetch": {
          const fr = await webFetch({
            url: String(args.url ?? ""),
            max_chars: typeof args.max_chars === "number" ? args.max_chars : 12_000,
            signal,
            defaultMode: this.llm.name === "mock" ? "mock" : "live",
          });
          return JSON.stringify(fr);
        }
        case "shell_exec": {
          const res = await this.sandboxd.exec(
            userId,
            {
              shell: true,
              cmd: String(args.cmd ?? ""),
              cwd: args.cwd ? String(args.cwd) : "/home/agent/workspace",
            },
            signal,
          );
          return JSON.stringify(res);
        }
        case "read_file": {
          const content = await this.sandboxd.readFile(userId, String(args.path ?? ""), signal);
          return JSON.stringify({ path: args.path, content });
        }
        case "write_file": {
          const fp = String(args.path ?? "");
          const r = await this.sandboxd.writeFile(userId, fp, String(args.content ?? ""), 0o644, signal);
          if (fp.startsWith("/home/agent/workspace/")) {
            const name = path.posix.basename(fp);
            recordArtifact({ kind: "file", path: fp, name });
          }
          return JSON.stringify({ path: fp, written: r.written });
        }
        case "list_files": {
          const r = await this.sandboxd.listDir(userId, String(args.path ?? "/home/agent/workspace"), signal);
          return JSON.stringify(r);
        }
        case "create_space_preview": {
          const rawName = String(args.name ?? "space").replace(/[^a-zA-Z0-9._-]/g, "");
          const fileName = rawName.endsWith(".html") ? rawName : `${rawName}.html`;
          const fullPath = `/home/agent/spaces/${fileName}`;
          await this.sandboxd.writeFile(userId, fullPath, String(args.html ?? ""));
          await this.sandboxd.writeFile(userId, `/home/agent/workspace/spaces/${fileName}`, String(args.html ?? "")).catch(() => {});
          spacesCreated.push(fileName);
          const previewUrl = `/spaces/${encodeURIComponent(userId)}/${encodeURIComponent(fileName)}`;
          recordArtifact({ kind: "space", path: fullPath, name: fileName, preview_url: previewUrl });
          return JSON.stringify({ ok: true, file: fullPath, preview_url: previewUrl });
        }
        case "browser_navigate": {
          const cdp = await this.getOrConnectCDP(userId);
          const targetUrl = String(args.url ?? "about:blank");
          this.upsertBrowserTask(userId, {
            title: `正在打开 ${targetUrl}`,
            url: targetUrl,
            status: "working",
            thread_id: threadId,
          });
          await cdp.navigate(targetUrl);
          let thumb = "";
          try {
            thumb = await cdp.screenshotBase64();
          } catch {}
          this.upsertBrowserTask(userId, {
            url: targetUrl,
            status: "working",
            thread_id: threadId,
            ...(thumb ? { thumbnail_b64: thumb } : {}),
          });
          return JSON.stringify({ ok: true, navigated: args.url });
        }
        case "browser_snapshot": {
          const cdp = await this.getOrConnectCDP(userId);
          const snap = await cdp.getPageSnapshot();
          let thumb = "";
          try {
            thumb = await cdp.screenshotBase64();
          } catch {}
          this.upsertBrowserTask(userId, {
            title: snap.title || "云端浏览器会话",
            url: snap.url,
            status: "working",
            thread_id: threadId,
            ...(thumb ? { thumbnail_b64: thumb } : {}),
          });
          return JSON.stringify(snap);
        }
        case "browser_click": {
          const cdp = await this.getOrConnectCDP(userId);
          const sel = JSON.stringify(String(args.selector ?? ""));
          const res = await cdp.send("Runtime.evaluate", {
            expression: `(() => { const el = document.querySelector(${sel}); if (!el) return "NOT_FOUND"; el.click(); return "CLICKED"; })()`,
            returnByValue: true,
          });
          return JSON.stringify(res);
        }
        case "browser_type": {
          const cdp = await this.getOrConnectCDP(userId);
          const sel = JSON.stringify(String(args.selector ?? ""));
          const txt = JSON.stringify(String(args.text ?? ""));
          const res = await cdp.send("Runtime.evaluate", {
            expression: `(() => { const el = document.querySelector(${sel}); if (!el) return "NOT_FOUND"; el.focus(); el.value = ${txt}; el.dispatchEvent(new Event('input', {bubbles:true})); return "TYPED"; })()`,
            returnByValue: true,
          });
          return JSON.stringify(res);
        }
        case "request_human_takeover": {
          const reason = String(args.reason ?? "Human input required");
          await this.requestTakeover(userId, reason, threadId);
          onTakeover(reason);
          return JSON.stringify({ status: "HUMAN_TAKEOVER", reason });
        }
        case "schedule_task": {
          if (!this.scheduler) return JSON.stringify({ error: "scheduler not configured" });
          const rec = this.scheduler.create({
            user_id: userId,
            kind: "schedule",
            name: String(args.name ?? "scheduled-task"),
            prompt: String(args.prompt ?? ""),
            delay_ms: Number(args.delay_ms ?? 5000),
          });
          return JSON.stringify(rec);
        }
        case "schedule_follow_up": {
          if (!this.scheduler) return JSON.stringify({ error: "scheduler not configured" });
          const rec = this.scheduler.create({
            user_id: userId,
            kind: "follow_up",
            name: String(args.title ?? "follow-up"),
            prompt: String(args.prompt ?? ""),
            tracker_id: args.tracker_id ? String(args.tracker_id) : undefined,
            delay_ms: Math.max(1000, Number(args.delay_seconds ?? 60) * 1000),
          });
          return JSON.stringify(rec);
        }
        case "memory_read": {
          if (!this.memory) return JSON.stringify({ error: "memory manager not configured" });
          const res = await this.memory.readMemoryFile(userId, String(args.path ?? "MEMORY.md"));
          return JSON.stringify(res);
        }
        case "memory_write": {
          if (!this.memory) return JSON.stringify({ error: "memory manager not configured" });
          const res = await this.memory.writeMemoryNote(userId, {
            scope: args.scope === "thread" ? "thread" : "global",
            thread_id: threadId,
            incognito,
            category: (args.category as "rule" | "fact" | "entity" | "preference" | "procedure" | "wiki") ?? "fact",
            path: args.path ? String(args.path) : undefined,
            title: args.title ? String(args.title) : undefined,
            content: String(args.content ?? ""),
            evidence: args.evidence ? String(args.evidence) : undefined,
            traps: args.traps ? String(args.traps) : undefined,
            salience: typeof args.salience === "number" ? args.salience : undefined,
            trust_tier: "user_explicit",
            replace: Boolean(args.replace),
          });
          return JSON.stringify(res);
        }
        case "memory_search": {
          if (!this.memory) return JSON.stringify({ error: "memory manager not configured" });
          const hits = await this.memory.search(userId, String(args.query ?? ""), {
            layers: Array.isArray(args.layers) ? args.layers.map(String) : undefined,
            limit: typeof args.limit === "number" ? args.limit : 8,
          });
          return JSON.stringify({ query: String(args.query ?? ""), hits });
        }
        case "memory_tag_salience": {
          if (!this.memory) return JSON.stringify({ error: "memory manager not configured" });
          const res = await this.memory.appendEpisode(userId, {
            thread_id: threadId,
            incognito,
            kind: "salience",
            salience: typeof args.importance === "number" ? args.importance : 0.85,
            trust_tier: "verified_system",
            tags: [String(args.tag ?? "general")],
            summary: String(args.summary ?? ""),
            raw_excerpt: String(args.evidence ?? args.summary ?? ""),
            tool_evidence: args.evidence ? String(args.evidence) : undefined,
            verified: true,
          });
          return JSON.stringify(res);
        }
        case "memory_forget": {
          if (!this.memory) return JSON.stringify({ error: "memory manager not configured" });
          const res = await this.memory.forgetMemory(userId, String(args.fact_or_path ?? ""));
          return JSON.stringify(res);
        }
        case "tracker_create": {
          if (!this.tracking) return JSON.stringify({ error: "tracking manager not configured" });
          const item = await this.tracking.create({
            user_id: userId,
            kind: "tracking",
            title: String(args.title ?? "New Tracker"),
            criteria: args.criteria ? String(args.criteria) : undefined,
            check_type: (args.check_type as "file" | "command" | "url" | "prompt") ?? "file",
            check_target: args.check_target ? String(args.check_target) : undefined,
            notify_on: (args.notify_on as "change_only" | "always" | "threshold") ?? "change_only",
          });
          return JSON.stringify(item);
        }
        case "tracker_update": {
          if (!this.tracking) return JSON.stringify({ error: "tracking manager not configured" });
          const updated = await this.tracking.update(userId, String(args.id ?? ""), {
            status: args.status as "active" | "needs_attention" | "paused" | "completed" | undefined,
            momentum: args.momentum ? String(args.momentum) : undefined,
            criteria: args.criteria ? String(args.criteria) : undefined,
          });
          return JSON.stringify(updated ?? { error: "tracker not found" });
        }
        case "tracker_check_now": {
          if (!this.tracking) return JSON.stringify({ error: "tracking manager not configured" });
          const res = await this.tracking.checkNow(userId, String(args.id ?? ""));
          return JSON.stringify(res);
        }
        case "goal_create": {
          if (!this.tracking) return JSON.stringify({ error: "tracking manager not configured" });
          const item = await this.tracking.create({
            user_id: userId,
            kind: "goal",
            title: String(args.title ?? "New Goal"),
            description: args.description ? String(args.description) : undefined,
            category: (args.category as "productivity" | "career" | "finance" | "health" | "interests" | "custom") ?? "productivity",
          });
          return JSON.stringify(item);
        }
        case "goal_add_subgoal": {
          if (!this.tracking) return JSON.stringify({ error: "tracking manager not configured" });
          const item = await this.tracking.create({
            user_id: userId,
            kind: "goal",
            parent_id: String(args.parent_id ?? ""),
            title: String(args.title ?? "Sub-goal"),
            description: args.description ? String(args.description) : undefined,
          });
          return JSON.stringify(item);
        }
        default:
          return JSON.stringify({ error: `unknown tool: ${toolName}` });
      }
    } catch (err) {
      return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
    }
  }
}
