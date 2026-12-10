import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { UserEventBus } from "./events.ts";
import type { ChatMessage, LLMProvider, ToolDef } from "./llm.ts";
import { HttpError } from "./memory.ts";
import {
  extractDomain,
  webFetch,
  type WebFetchResponse,
  type WebSearchResultItem,
} from "./webfetch.ts";

export type ActivityStatus = "running" | "completed" | "stopped" | "failed";
export type WorkerProfile = "research" | "sandbox" | "browser" | "general";
export type WorkerStepKind =
  | "web_search"
  | "web_fetch"
  | "sandbox_exec"
  | "egress_fetch"
  | "browser"
  | "memory"
  | "thinking"
  | "steered"
  | "stopped";

export interface ActivityStep {
  id: string;
  kind: "started" | "spawn_worker" | "steered" | "stopped" | "completed" | "failed";
  status: "running" | "completed" | "failed" | "stopped";
  title: string;
  subtitle?: string;
  detail?: string;
  worker_id?: string;
  timestamp: string;
}

export interface FetchedPageSummary {
  title: string;
  domain: string;
  url: string;
  final_url: string;
  fetched_at: string;
  total_lines: number;
  excerpt: string;
}

export interface WorkerStep {
  id: string;
  kind: WorkerStepKind;
  status: "running" | "completed" | "failed";
  title: string;
  subtitle?: string;
  detail?: string;
  query?: string;
  url?: string;
  sources?: WebSearchResultItem[];
  fetched_page?: FetchedPageSummary;
  latency_ms?: number;
  started_at: string;
  completed_at?: string;
}

export interface SubAgentWorker {
  id: string;
  activity_id: string;
  user_id: string;
  thread_id: string;
  incognito?: boolean;
  subagent_index: number;
  subagent_label: string;
  title: string;
  goal: string;
  profile: WorkerProfile;
  status: ActivityStatus;
  current_subtitle: string;
  steps: WorkerStep[];
  steering_queue: string[];
  sources: WebSearchResultItem[];
  result_summary?: string;
  error?: string;
  started_at: string;
  updated_at: string;
  completed_at?: string;
}

export interface ActivityRun {
  id: string;
  user_id: string;
  thread_id: string;
  incognito?: boolean;
  title: string;
  subtitle: string;
  status: ActivityStatus;
  created_at: string;
  updated_at: string;
  completed_at?: string;
  main_steps: ActivityStep[];
  worker_ids: string[];
  summary?: string;
  sources?: WebSearchResultItem[];
  created_files?: string[];
}

export interface ActivityRunWithSubagents extends ActivityRun {
  subagents: SubAgentWorker[];
}

export interface AvatarStatusState {
  state: "idle" | "working";
  label: string;
  subtitle?: string;
  activity_id?: string;
  worker_id?: string;
  active_workers_count: number;
}

export interface WorkerToolDelegate {
  getLLM: () => LLMProvider;
  executeSandboxTool: (
    userId: string,
    threadId: string,
    incognito: boolean,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{ result: string; createdFile?: string }>;
  onWorkerCompleted: (worker: SubAgentWorker, activity: ActivityRun) => Promise<void>;
  runDetached?: <T>(fn: () => T) => T;
}

const NATIVE_SEARCH_WORKER_SYSTEM_PROMPT = [
  "[SUBAGENT_WORKER_MODE]",
  "You are an autonomous background Sub-Agent Worker (子智能体) executing a delegated task for the user while the Foreground Concierge stays free to chat.",
  "",
  "LANGUAGE & REGION MATCHING FIRST:",
  "- ALWAYS match the user's language and server/region FIRST. For Chinese queries (especially Chinese-server game/product questions like 《流放之路 2》/国服/腾讯公告/退款回调/宠物升级卷轴), search in CHINESE FIRST (e.g. `流放之路2 宠物升级卷轴 退款回调 官方公告` or `流放之路 降临 拾取宠物 功能调整 公告`), targeting official Chinese sites and communities (`poe2.qq.com`, `caimogu.cc`, `nga.178.com`, `bilibili.com`, `poe2db.tw`) rather than unrelated English international forums!",
  "",
  "NATIVE WEB SEARCH & TOOL HIERARCHY:",
  "1. You have OpenAI Responses API built-in `web_search` enabled directly on this model turn! Use it directly to search and verify authoritative primary sources quickly.",
  "2. Only call `web_fetch` if you need to read the raw full text of 1 specific primary URL that your built-in web search surfaced.",
  "3. NEVER launch `browser_navigate` / Chromium for search engines or ordinary readable web articles!",
  "4. Only use `browser_navigate` / `browser_snapshot` when the task explicitly requires interactive JavaScript login, MFA/human takeover, or dynamic SPA interaction.",
  "5. Only use `shell_exec` / `read_file` / `write_file` when local workspace code execution or file operations are needed.",
  "",
  "EXECUTION & OUTPUT RULES:",
  "- If you receive a mid-flight steering message (【用户中途补充/转向指令】), immediately adapt your search/steps and address the new requirement in your final report.",
  "- Ground every conclusion in verified primary sources and cite exact titles/URLs.",
  "- Respond concisely and clearly in the user's language (default Chinese for Chinese queries) with a direct conclusion first, followed by structured key points and practical takeaways.",
].join("\n");

const BROWSER_FALLBACK_WORKER_SYSTEM_PROMPT = [
  "[SUBAGENT_WORKER_MODE]",
  "You are an autonomous background Sub-Agent Worker (子智能体) executing a delegated task for the user while the Foreground Concierge stays free to chat.",
  "",
  "当前模型提供商不支持 OpenAI Responses API 内置 `web_search`，请使用隔离云电脑浏览器工具（`browser_navigate` / `browser_snapshot` / `browser_click` / `browser_type`）在后台完成网页查询与阅读，完成后整理清晰结论返回。",
  "- Match the user's language and region FIRST (Chinese queries & official Chinese pages for Chinese questions).",
  "- If you receive a mid-flight steering message (【用户中途补充/转向指令】), immediately adapt your browser navigation and address it in your final report.",
  "- Return a clear, structured summary citing the pages you visited.",
].join("\n");

const COMMON_SANDBOX_AND_BROWSER_TOOLS: ToolDef[] = [
  {
    name: "shell_exec",
    description: "Run a shell command inside the user's isolated Linux microVM (lazy-boots VM only if needed).",
    parameters: {
      type: "object",
      properties: {
        cmd: { type: "string" },
        cwd: { type: "string" },
      },
      required: ["cmd"],
    },
  },
  {
    name: "read_file",
    description: "Read a UTF-8 file from the user's isolated microVM workspace.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Write a UTF-8 file inside the user's isolated microVM workspace.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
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
    name: "browser_navigate",
    description: "Open a URL in the isolated Chromium Browser Cell.",
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
  },
  {
    name: "browser_snapshot",
    description: "Inspect the active Chromium browser page.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "browser_click",
    description: "Click a CSS selector in the isolated Chromium Browser Cell.",
    parameters: {
      type: "object",
      properties: { selector: { type: "string" } },
      required: ["selector"],
    },
  },
  {
    name: "browser_type",
    description: "Type text into a CSS selector in the isolated Chromium Browser Cell.",
    parameters: {
      type: "object",
      properties: { selector: { type: "string" }, text: { type: "string" } },
      required: ["selector", "text"],
    },
  },
  {
    name: "memory_search",
    description: "Search the user's multi-tier long-term memory.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" }, limit: { type: "number" } },
      required: ["query"],
    },
  },
];

const WEB_FETCH_TOOL: ToolDef = {
  name: "web_fetch",
  description:
    "Optional lightweight HTTP page fetcher with strict SSRF protection and UTF-8/GB18030 decoding for reading full raw text of 1 specific authoritative URL.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "Public http:// or https:// URL to fetch" },
      max_chars: { type: "number", description: "Maximum characters to return (default 12000)" },
    },
    required: ["url"],
  },
};

export const NATIVE_SEARCH_WORKER_TOOLS: ToolDef[] = [WEB_FETCH_TOOL, ...COMMON_SANDBOX_AND_BROWSER_TOOLS];
export const BROWSER_FALLBACK_WORKER_TOOLS: ToolDef[] = [...COMMON_SANDBOX_AND_BROWSER_TOOLS];

function formatSubAgentLabel(index: number): string {
  return `子智能体 ${String(index).padStart(2, "0")}`;
}

function dedupSources(existing: WebSearchResultItem[], incoming: WebSearchResultItem[]): WebSearchResultItem[] {
  const map = new Map<string, WebSearchResultItem>();
  for (const s of [...existing, ...incoming]) {
    const key = s.url.trim().toLowerCase().replace(/\/+$/, "");
    if (!key) continue;
    if (!map.has(key)) {
      map.set(key, s);
    } else if (!map.get(key)!.snippet && s.snippet) {
      map.set(key, s);
    }
  }
  return [...map.values()];
}

function mapToolToStepKind(toolName: string): WorkerStepKind {
  if (toolName === "web_search") return "web_search";
  if (toolName === "web_fetch") return "web_fetch";
  if (toolName.startsWith("browser_")) return "browser";
  if (toolName.startsWith("memory_")) return "memory";
  if (toolName === "egress_fetch") return "egress_fetch";
  return "sandbox_exec";
}

function describeRunningTool(toolName: string, args: Record<string, unknown>): { title: string; subtitle: string } {
  switch (toolName) {
    case "web_search": {
      const q = String(args.query ?? "").trim();
      return {
        title: `正在搜索网页：${q.slice(0, 48)}`,
        subtitle: `正在搜索「${q.slice(0, 28)}」`,
      };
    }
    case "web_fetch": {
      const u = String(args.url ?? "").trim();
      let host = u;
      try {
        host = new URL(u).hostname;
      } catch {}
      return {
        title: `正在抓取页面：${host}`,
        subtitle: `正在抓取 ${host}`,
      };
    }
    case "shell_exec": {
      const cmd = String(args.cmd ?? "").trim().slice(0, 40);
      return { title: `执行云电脑命令：${cmd}`, subtitle: `正在云电脑执行命令` };
    }
    case "browser_navigate": {
      const u = String(args.url ?? "").trim();
      return { title: `打开浏览器页面：${u.slice(0, 48)}`, subtitle: `正在操作云端浏览器` };
    }
    case "memory_search": {
      const q = String(args.query ?? "").trim();
      return { title: `检索长期记忆：${q.slice(0, 36)}`, subtitle: `正在检索长期记忆` };
    }
    default:
      return { title: `调用工具：${toolName}`, subtitle: `正在执行 ${toolName}` };
  }
}

interface PersistedWorkerState {
  activities: ActivityRun[];
  workers: SubAgentWorker[];
}

export class WorkerManager {
  private activities = new Map<string, ActivityRun>();
  private workers = new Map<string, SubAgentWorker>();
  private activeControllers = new Map<string, AbortController>();
  private runningPromises = new Set<Promise<void>>();

  constructor(
    private readonly events: UserEventBus,
    private readonly delegate: WorkerToolDelegate,
    private readonly storePath?: string,
  ) {
    this.load();
  }

  // --------------------------------------------------------------------------
  // Queries & Multi-Tenant Safe Accessors
  // --------------------------------------------------------------------------

  listActivities(userId: string, limit = 50): ActivityRunWithSubagents[] {
    const list = [...this.activities.values()]
      .filter((a) => a.user_id === userId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit);
    return list.map((a) => this.attachSubagents(a));
  }

  getActivityForUser(userId: string, activityId: string): ActivityRunWithSubagents | null {
    const act = this.activities.get(activityId);
    if (!act) return null;
    if (act.user_id !== userId) {
      throw new HttpError(403, "Cross-tenant activity access forbidden");
    }
    return this.attachSubagents(act);
  }

  listWorkers(userId: string, opts?: { status?: ActivityStatus; includeCompleted?: boolean }): SubAgentWorker[] {
    let list = [...this.workers.values()].filter((w) => w.user_id === userId);
    if (opts?.status) {
      list = list.filter((w) => w.status === opts.status);
    } else if (opts?.includeCompleted === false) {
      list = list.filter((w) => w.status === "running");
    }
    return list.sort((a, b) => b.started_at.localeCompare(a.started_at));
  }

  getWorkerForUser(userId: string, workerId: string): SubAgentWorker | null {
    const worker = this.workers.get(workerId);
    if (!worker) return null;
    if (worker.user_id !== userId) {
      throw new HttpError(403, "Cross-tenant worker access forbidden");
    }
    return this.cloneWorker(worker);
  }

  getAvatarStatus(userId: string): AvatarStatusState {
    const running = this.listWorkers(userId, { status: "running" });
    if (running.length === 0) {
      return {
        state: "idle",
        label: "已连接",
        subtitle: "专属云电脑就绪",
        active_workers_count: 0,
      };
    }
    const primary = running[0];
    return {
      state: "working",
      label: primary.title,
      subtitle: primary.current_subtitle,
      activity_id: primary.activity_id,
      worker_id: primary.id,
      active_workers_count: running.length,
    };
  }

  // --------------------------------------------------------------------------
  // Lifecycle: Spawn, Steer, Stop
  // --------------------------------------------------------------------------

  spawnWorker(input: {
    userId: string;
    threadId: string;
    incognito?: boolean;
    title: string;
    goal: string;
    profile?: WorkerProfile;
    initialQueries?: string[];
    activityId?: string;
  }): { worker: SubAgentWorker; activity: ActivityRunWithSubagents } {
    const now = new Date().toISOString();
    const cleanTitle = input.title.trim() || "后台调研任务";
    const profile: WorkerProfile = input.profile ?? "research";

    let activity = input.activityId ? this.activities.get(input.activityId) : undefined;
    const isNewActivity = !activity || activity.user_id !== input.userId;

    if (isNewActivity) {
      const actId = `act_${crypto.randomBytes(6).toString("hex")}`;
      activity = {
        id: actId,
        user_id: input.userId,
        thread_id: input.threadId,
        incognito: Boolean(input.incognito),
        title: cleanTitle,
        subtitle: "正在启动子智能体…",
        status: "running",
        created_at: now,
        updated_at: now,
        main_steps: [
          {
            id: `mstep_${crypto.randomBytes(4).toString("hex")}`,
            kind: "started",
            status: "completed",
            title: "已开始",
            detail: input.goal,
            timestamp: now,
          },
        ],
        worker_ids: [],
        sources: [],
        created_files: [],
      };
      this.activities.set(actId, activity);
    }

    const subIndex = activity!.worker_ids.length + 1;
    const subLabel = formatSubAgentLabel(subIndex);
    const workerId = `wrk_${crypto.randomBytes(6).toString("hex")}`;
    const worker: SubAgentWorker = {
      id: workerId,
      activity_id: activity!.id,
      user_id: input.userId,
      thread_id: input.threadId,
      incognito: Boolean(input.incognito),
      subagent_index: subIndex,
      subagent_label: subLabel,
      title: cleanTitle,
      goal: input.goal,
      profile,
      status: "running",
      current_subtitle: `${subLabel} 已启动，准备执行查询`,
      steps: [],
      steering_queue: [],
      sources: [],
      started_at: now,
      updated_at: now,
    };

    this.workers.set(workerId, worker);
    activity!.worker_ids.push(workerId);
    activity!.status = "running";
    activity!.subtitle = worker.current_subtitle;
    activity!.updated_at = now;
    activity!.main_steps.push({
      id: `mstep_${crypto.randomBytes(4).toString("hex")}`,
      kind: "spawn_worker",
      status: "completed",
      title: `启动${subLabel}：${cleanTitle}`,
      subtitle: input.goal.slice(0, 120),
      worker_id: workerId,
      timestamp: now,
    });

    const ac = new AbortController();
    this.activeControllers.set(workerId, ac);
    this.persist();

    const fullActivity = this.attachSubagents(activity!);
    if (isNewActivity) {
      this.events.publish(input.userId, "activity_created", { activity: fullActivity });
    } else {
      this.events.publish(input.userId, "activity_updated", { activity: fullActivity });
    }
    this.events.publish(input.userId, "worker_spawned", {
      worker: this.cloneWorker(worker),
      activity_id: activity!.id,
    });
    this.publishAvatarStatus(input.userId);

    const runInCleanContext = this.delegate.runDetached ?? (<T>(fn: () => T) => fn());
    const loopPromise = runInCleanContext(() =>
      this.runWorkerLoop(worker, activity!, ac, input.initialQueries),
    );
    const tracked = loopPromise.finally(() => {
      this.runningPromises.delete(tracked);
    });
    this.runningPromises.add(tracked);

    return { worker: this.cloneWorker(worker), activity: fullActivity };
  }

  steerWorker(userId: string, workerId: string, instruction: string): { worker: SubAgentWorker; activity: ActivityRunWithSubagents } {
    const worker = this.workers.get(workerId);
    if (!worker) {
      throw new HttpError(404, `Worker ${workerId} not found`);
    }
    if (worker.user_id !== userId) {
      throw new HttpError(403, "Cross-tenant worker steer forbidden");
    }
    if (worker.status !== "running") {
      throw new HttpError(409, `Worker ${workerId} is not running (status=${worker.status})`);
    }
    const clean = instruction.trim();
    if (!clean) {
      throw new HttpError(400, "Steering instruction must not be empty");
    }

    const now = new Date().toISOString();
    worker.steering_queue.push(clean);
    worker.current_subtitle = `已收到补充指令：${clean.slice(0, 42)}`;
    worker.updated_at = now;
    worker.steps.push({
      id: `wstep_${crypto.randomBytes(4).toString("hex")}`,
      kind: "steered",
      status: "completed",
      title: `收到用户转向指令：${clean.slice(0, 48)}`,
      detail: clean,
      started_at: now,
      completed_at: now,
    });

    const activity = this.activities.get(worker.activity_id)!;
    activity.subtitle = worker.current_subtitle;
    activity.updated_at = now;
    activity.main_steps.push({
      id: `mstep_${crypto.randomBytes(4).toString("hex")}`,
      kind: "steered",
      status: "completed",
      title: `调整${worker.subagent_label}方向：${clean.slice(0, 44)}`,
      detail: clean,
      worker_id: worker.id,
      timestamp: now,
    });

    this.persist();
    const fullActivity = this.attachSubagents(activity);
    this.events.publish(userId, "worker_steered", {
      worker: this.cloneWorker(worker),
      instruction: clean,
      activity_id: activity.id,
    });
    this.events.publish(userId, "activity_updated", { activity: fullActivity });
    this.publishAvatarStatus(userId);
    return { worker: this.cloneWorker(worker), activity: fullActivity };
  }

  stopWorker(userId: string, workerId: string, reason?: string): { worker: SubAgentWorker; activity: ActivityRunWithSubagents } {
    const worker = this.workers.get(workerId);
    if (!worker) {
      throw new HttpError(404, `Worker ${workerId} not found`);
    }
    if (worker.user_id !== userId) {
      throw new HttpError(403, "Cross-tenant worker stop forbidden");
    }

    const activity = this.activities.get(worker.activity_id)!;
    if (worker.status !== "running") {
      return { worker: this.cloneWorker(worker), activity: this.attachSubagents(activity) };
    }

    const now = new Date().toISOString();
    const stopReason = reason?.trim() || "已由用户手动停止";

    // Transition status BEFORE aborting so the loop sees status === "stopped" immediately
    worker.status = "stopped";
    worker.completed_at = now;
    worker.updated_at = now;
    worker.current_subtitle = `已停止 · ${stopReason}`;

    for (const st of worker.steps) {
      if (st.status === "running") {
        st.status = "failed";
        st.completed_at = now;
        st.subtitle = "已中止";
      }
    }
    worker.steps.push({
      id: `wstep_${crypto.randomBytes(4).toString("hex")}`,
      kind: "stopped",
      status: "completed",
      title: `任务已停止`,
      detail: stopReason,
      started_at: now,
      completed_at: now,
    });

    const ac = this.activeControllers.get(workerId);
    if (ac) {
      ac.abort();
      this.activeControllers.delete(workerId);
    }

    activity.main_steps.push({
      id: `mstep_${crypto.randomBytes(4).toString("hex")}`,
      kind: "stopped",
      status: "stopped",
      title: `已停止${worker.subagent_label}`,
      detail: stopReason,
      worker_id: worker.id,
      timestamp: now,
    });

    const siblingsRunning = activity.worker_ids
      .map((id) => this.workers.get(id))
      .some((w) => w && w.status === "running");

    if (!siblingsRunning) {
      activity.status = "stopped";
      activity.completed_at = now;
      activity.subtitle = `已停止 · ${stopReason}`;
    }
    activity.updated_at = now;

    this.persist();
    const fullActivity = this.attachSubagents(activity);
    this.events.publish(userId, "worker_stopped", {
      worker: this.cloneWorker(worker),
      reason: stopReason,
      activity_id: activity.id,
    });
    this.events.publish(userId, "activity_updated", { activity: fullActivity });
    this.publishAvatarStatus(userId);

    return { worker: this.cloneWorker(worker), activity: fullActivity };
  }

  async close(): Promise<void> {
    for (const [id, ac] of this.activeControllers.entries()) {
      const w = this.workers.get(id);
      if (w && w.status === "running") {
        w.status = "stopped";
        w.completed_at = new Date().toISOString();
      }
      ac.abort();
    }
    this.activeControllers.clear();
    if (this.runningPromises.size > 0) {
      await Promise.allSettled([...this.runningPromises]);
    }
  }

  // --------------------------------------------------------------------------
  // Background Worker Async ReAct Loop
  // --------------------------------------------------------------------------

  private async runWorkerLoop(
    worker: SubAgentWorker,
    activity: ActivityRun,
    ac: AbortController,
    initialQueries?: string[],
  ): Promise<void> {
    const llm = this.delegate.getLLM();
    const fetchMode: "live" | "mock" = llm.name === "mock" ? "mock" : "live";
    let useNativeWebSearch = llm.supportsNativeWebSearch();

    const initialHint =
      initialQueries && initialQueries.length > 0
        ? `\nSuggested initial search queries: ${initialQueries.join(" | ")}`
        : "";

    const messages: ChatMessage[] = [
      {
        role: "system",
        content: useNativeWebSearch ? NATIVE_SEARCH_WORKER_SYSTEM_PROMPT : BROWSER_FALLBACK_WORKER_SYSTEM_PROMPT,
      },
      {
        role: "user",
        content: `Task Title: ${worker.title}\nProfile: ${worker.profile}\nGoal: ${worker.goal}${initialHint}`,
      },
    ];

    const maxRounds = 8;
    const loopStartMs = Date.now();
    const HARD_SYNTHESIS_BUDGET_MS = 55_000;
    let wrapUpInjected = false;
    let finalReport = "";

    try {
      for (let round = 0; round < maxRounds; round++) {
        if (ac.signal.aborted || worker.status !== "running") {
          return;
        }

        // Drain any user steering directives enqueued mid-flight
        if (worker.steering_queue.length > 0) {
          const directives = worker.steering_queue.splice(0, worker.steering_queue.length);
          messages.push({
            role: "user",
            content: `【用户中途补充/转向指令】：${directives.join("\n")}\n请立即结合上述补充要求调整后续查询并体现在最终回复中。`,
          });
        }

        const elapsedMs = Date.now() - loopStartMs;
        const hitHardSynthesis = elapsedMs >= HARD_SYNTHESIS_BUDGET_MS || round >= 6;
        const baseTools = useNativeWebSearch ? NATIVE_SEARCH_WORKER_TOOLS : BROWSER_FALLBACK_WORKER_TOOLS;
        const availableTools = hitHardSynthesis ? [] : baseTools;
        const enableSearchThisRound = useNativeWebSearch && !hitHardSynthesis;

        if (hitHardSynthesis && !wrapUpInjected) {
          wrapUpInjected = true;
          messages.push({
            role: "system",
            content: "请立即基于已收集的权威来源整理清晰、结构化的最终结论并结束任务。",
          });
        }

        // Publish live status while LLM (and server-side OpenAI web_search_call) executes
        if (round === 0) {
          const liveSub = enableSearchThisRound
            ? "正在通过 OpenAI 内置网页搜索检索权威来源…"
            : "正在通过云端浏览器后台执行查询…";
          worker.current_subtitle = liveSub;
          activity.subtitle = liveSub;
          worker.updated_at = new Date().toISOString();
          activity.updated_at = worker.updated_at;
          this.events.publish(worker.user_id, "activity_updated", { activity: this.attachSubagents(activity) });
          this.publishAvatarStatus(worker.user_id);
        }

        const callStartMs = Date.now();
        const resp = await llm.complete(messages, availableTools, {
          signal: ac.signal,
          enableNativeWebSearch: enableSearchThisRound,
          reasoningEffort: enableSearchThisRound ? "medium" : "low",
        });
        const callLatencyMs = Date.now() - callStartMs;

        if (ac.signal.aborted || worker.status !== "running") {
          return;
        }

        // Seamless runtime fallback if an OpenAI-compatible endpoint rejects { type: "web_search" }!
        if (resp.native_web_search_unsupported && useNativeWebSearch) {
          useNativeWebSearch = false;
          messages[0] = { role: "system", content: BROWSER_FALLBACK_WORKER_SYSTEM_PROMPT };
          const nowIso = new Date().toISOString();
          const fbStep: WorkerStep = {
            id: `wstep_${crypto.randomBytes(4).toString("hex")}`,
            kind: "thinking",
            status: "completed",
            title: "当前模型端点不支持内置 web_search，已自动切换至云端浏览器查询",
            subtitle: "切换至云端浏览器回退模式",
            started_at: nowIso,
            completed_at: nowIso,
          };
          worker.steps.push(fbStep);
          worker.current_subtitle = fbStep.subtitle!;
          worker.updated_at = nowIso;
          activity.subtitle = fbStep.subtitle!;
          activity.updated_at = nowIso;
          this.persist();
          this.events.publish(worker.user_id, "worker_step", {
            worker_id: worker.id,
            activity_id: activity.id,
            step: fbStep,
            current_subtitle: worker.current_subtitle,
          });
          this.events.publish(worker.user_id, "activity_updated", { activity: this.attachSubagents(activity) });
          this.publishAvatarStatus(worker.user_id);
          continue;
        }

        // Record native OpenAI Responses API server-side web_search_call items as real WorkerSteps!
        if (resp.native_web_search_calls && resp.native_web_search_calls.length > 0) {
          const perStepMs = Math.max(1, Math.round(callLatencyMs / resp.native_web_search_calls.length));
          for (const nwc of resp.native_web_search_calls) {
            const stepIso = new Date().toISOString();
            const isOpenPage = nwc.action_type === "open_page" || nwc.action_type === "find_in_page";
            const nwcStep: WorkerStep = isOpenPage
              ? {
                  id: `wstep_${crypto.randomBytes(4).toString("hex")}`,
                  kind: "web_fetch",
                  status: nwc.status === "failed" ? "failed" : "completed",
                  title: `已打开页面：${nwc.url || "网页"}`,
                  subtitle: `OpenAI 内置浏览 (${extractDomain(nwc.url || "") || "web"})`,
                  url: nwc.url,
                  latency_ms: perStepMs,
                  started_at: stepIso,
                  completed_at: stepIso,
                }
              : {
                  id: `wstep_${crypto.randomBytes(4).toString("hex")}`,
                  kind: "web_search",
                  status: nwc.status === "failed" ? "failed" : "completed",
                  title: `找到 ${nwc.sources.length} 个网页结果：${nwc.query || worker.title}`,
                  subtitle: `已搜索 ${nwc.sources.length} 个来源 (OpenAI Responses web_search)`,
                  query: nwc.query || worker.title,
                  sources: nwc.sources,
                  detail: nwc.sources.slice(0, 8).map((s) => `- ${s.title} (${s.domain})`).join("\n"),
                  latency_ms: perStepMs,
                  started_at: stepIso,
                  completed_at: stepIso,
                };
            worker.steps.push(nwcStep);
            if (nwc.sources.length > 0) {
              worker.sources = dedupSources(worker.sources, nwc.sources.slice(0, 12));
              activity.sources = dedupSources(activity.sources ?? [], nwc.sources.slice(0, 12));
            }
            worker.current_subtitle = nwcStep.subtitle || nwcStep.title;
            worker.updated_at = stepIso;
            activity.subtitle = worker.current_subtitle;
            activity.updated_at = stepIso;
            this.persist();
            this.events.publish(worker.user_id, "worker_step", {
              worker_id: worker.id,
              activity_id: activity.id,
              step: nwcStep,
              current_subtitle: worker.current_subtitle,
            });
            this.events.publish(worker.user_id, "activity_updated", { activity: this.attachSubagents(activity) });
            this.publishAvatarStatus(worker.user_id);
          }
        }

        // Merge grounded url_citation annotations FIRST (highest relevance!) into worker & activity sources
        if (resp.citations && resp.citations.length > 0) {
          const citedItems: WebSearchResultItem[] = resp.citations.map((c) => ({
            title: c.title,
            url: c.url,
            domain: c.domain,
            snippet: c.snippet,
          }));
          worker.sources = dedupSources(citedItems, worker.sources);
          activity.sources = dedupSources(citedItems, activity.sources ?? []);
        }

        if (resp.tool_calls.length === 0) {
          finalReport = resp.content.trim();
          break;
        }

        messages.push({
          role: "assistant",
          content: resp.content,
          tool_calls: resp.tool_calls,
          ...(resp.raw_output_items ? { raw_output_items: resp.raw_output_items } : {}),
        });

        for (const tc of resp.tool_calls) {
          if (ac.signal.aborted || worker.status !== "running") {
            return;
          }

          const stepStartMs = Date.now();
          const stepStartIso = new Date().toISOString();
          const desc = describeRunningTool(tc.name, tc.arguments);
          const step: WorkerStep = {
            id: `wstep_${crypto.randomBytes(4).toString("hex")}`,
            kind: mapToolToStepKind(tc.name),
            status: "running",
            title: desc.title,
            subtitle: desc.subtitle,
            ...(tc.name === "web_fetch" || tc.name === "browser_navigate"
              ? { url: String(tc.arguments.url ?? "") }
              : {}),
            started_at: stepStartIso,
          };

          worker.steps.push(step);
          worker.current_subtitle = desc.subtitle;
          worker.updated_at = stepStartIso;
          activity.subtitle = desc.subtitle;
          activity.updated_at = stepStartIso;
          this.persist();
          this.events.publish(worker.user_id, "worker_step", {
            worker_id: worker.id,
            activity_id: activity.id,
            step,
            current_subtitle: worker.current_subtitle,
          });
          this.events.publish(worker.user_id, "activity_updated", { activity: this.attachSubagents(activity) });
          this.publishAvatarStatus(worker.user_id);

          let toolResultStr = "";
          let stepOk = true;

          try {
            if (tc.name === "web_fetch") {
              const targetUrl = String(tc.arguments.url ?? "").trim();
              const maxChars = typeof tc.arguments.max_chars === "number" ? tc.arguments.max_chars : 12_000;
              const fr: WebFetchResponse = await webFetch({
                url: targetUrl,
                max_chars: maxChars,
                signal: ac.signal,
                defaultMode: fetchMode,
              });
              toolResultStr = JSON.stringify(fr);
              stepOk = fr.ok;
              step.url = fr.final_url || targetUrl;
              if (fr.ok) {
                step.title = `已打开页面：${fr.title || fr.domain}`;
                step.subtitle = `已读取 ${fr.domain}（${fr.total_lines} 行）`;
                step.detail = fr.content.slice(0, 4000);
                step.fetched_page = {
                  title: fr.title,
                  domain: fr.domain,
                  url: fr.url,
                  final_url: fr.final_url,
                  fetched_at: fr.fetched_at,
                  total_lines: fr.total_lines,
                  excerpt: fr.excerpt,
                };
              } else {
                step.title = `抓取页面失败：${fr.domain || targetUrl}`;
                step.subtitle = `${fr.error_code ?? "ERROR"}: ${fr.error ?? "fetch failed"}`;
                step.detail = fr.error;
              }
            } else {
              const delegated = await this.delegate.executeSandboxTool(
                worker.user_id,
                worker.thread_id,
                Boolean(worker.incognito),
                tc.name,
                tc.arguments,
                ac.signal,
              );
              toolResultStr = delegated.result;
              if (delegated.createdFile) {
                activity.created_files = [...new Set([...(activity.created_files ?? []), delegated.createdFile])];
              }
              try {
                const parsed = JSON.parse(toolResultStr) as { error?: string; exit_code?: number };
                if (parsed.error || (typeof parsed.exit_code === "number" && parsed.exit_code !== 0)) {
                  stepOk = false;
                }
              } catch {}
              step.detail = toolResultStr.slice(0, 2000);
              step.subtitle = stepOk ? "执行完成" : "执行出现错误";
            }
          } catch (toolErr) {
            if (ac.signal.aborted || worker.status !== "running") {
              return;
            }
            stepOk = false;
            const msg = toolErr instanceof Error ? toolErr.message : String(toolErr);
            toolResultStr = JSON.stringify({ ok: false, error: msg });
            step.subtitle = msg.slice(0, 140);
            step.detail = msg;
          }

          if (ac.signal.aborted || worker.status !== "running") {
            return;
          }

          const stepEndIso = new Date().toISOString();
          step.status = stepOk ? "completed" : "failed";
          step.latency_ms = Date.now() - stepStartMs;
          step.completed_at = stepEndIso;

          worker.current_subtitle = step.subtitle || step.title;
          worker.updated_at = stepEndIso;
          activity.subtitle = worker.current_subtitle;
          activity.updated_at = stepEndIso;
          this.persist();

          this.events.publish(worker.user_id, "worker_step", {
            worker_id: worker.id,
            activity_id: activity.id,
            step,
            current_subtitle: worker.current_subtitle,
          });
          this.events.publish(worker.user_id, "activity_updated", { activity: this.attachSubagents(activity) });
          this.publishAvatarStatus(worker.user_id);

          messages.push({ role: "tool", tool_call_id: tc.id, name: tc.name, content: toolResultStr });
        }
      }

      // Guard: never finalize or emit proactive completion after a user stop!
      if (ac.signal.aborted || worker.status !== "running") {
        return;
      }

      if (!finalReport) {
        // Fallback synthesis if loop hit maxRounds
        const sourceBullets = worker.sources.slice(0, 4).map((s) => `- [${s.title}](${s.url})：${s.snippet}`);
        finalReport =
          sourceBullets.length > 0
            ? `已完成「${worker.title}」的网页检索与资料核查，核心参考来源如下：\n\n${sourceBullets.join("\n")}`
            : `已完成「${worker.title}」的后台执行。`;
      }

      const doneIso = new Date().toISOString();
      worker.status = "completed";
      worker.result_summary = finalReport;
      worker.current_subtitle =
        worker.sources.length > 0 ? `已完成 · 已核查 ${worker.sources.length} 个来源` : "已完成";
      worker.completed_at = doneIso;
      worker.updated_at = doneIso;
      this.activeControllers.delete(worker.id);

      const siblingsStillRunning = activity.worker_ids
        .map((id) => this.workers.get(id))
        .some((w) => w && w.status === "running");

      if (!siblingsStillRunning) {
        activity.status = "completed";
        activity.completed_at = doneIso;
        activity.summary = finalReport;
        activity.sources = dedupSources(activity.sources ?? [], worker.sources);
        activity.subtitle = worker.current_subtitle;
        activity.main_steps.push({
          id: `mstep_${crypto.randomBytes(4).toString("hex")}`,
          kind: "completed",
          status: "completed",
          title: "已完成",
          subtitle: worker.current_subtitle,
          detail: finalReport,
          worker_id: worker.id,
          timestamp: doneIso,
        });
      }
      activity.updated_at = doneIso;
      this.persist();

      const fullActivity = this.attachSubagents(activity);
      this.events.publish(worker.user_id, "worker_completed", {
        worker: this.cloneWorker(worker),
        activity_id: activity.id,
      });
      this.events.publish(worker.user_id, "activity_completed", {
        activity: fullActivity,
      });
      this.publishAvatarStatus(worker.user_id);

      // Async Foreground Synthesis Push (persists proactive message & pushes SSE)
      await this.delegate.onWorkerCompleted(this.cloneWorker(worker), fullActivity);
    } catch (err) {
      this.activeControllers.delete(worker.id);
      if (ac.signal.aborted || worker.status === "stopped") {
        return;
      }
      const failIso = new Date().toISOString();
      const errMsg = err instanceof Error ? err.message : String(err);
      worker.status = "failed";
      worker.error = errMsg;
      worker.current_subtitle = `执行失败：${errMsg.slice(0, 80)}`;
      worker.completed_at = failIso;
      worker.updated_at = failIso;

      const siblingsRunning = activity.worker_ids
        .map((id) => this.workers.get(id))
        .some((w) => w && w.status === "running");
      if (!siblingsRunning) {
        activity.status = "failed";
        activity.completed_at = failIso;
        activity.subtitle = worker.current_subtitle;
        activity.main_steps.push({
          id: `mstep_${crypto.randomBytes(4).toString("hex")}`,
          kind: "failed",
          status: "failed",
          title: `${worker.subagent_label} 执行失败`,
          detail: errMsg,
          worker_id: worker.id,
          timestamp: failIso,
        });
      }
      activity.updated_at = failIso;
      this.persist();

      const fullActivity = this.attachSubagents(activity);
      this.events.publish(worker.user_id, "worker_failed", {
        worker: this.cloneWorker(worker),
        error: errMsg,
        activity_id: activity.id,
      });
      this.events.publish(worker.user_id, "activity_updated", { activity: fullActivity });
      this.publishAvatarStatus(worker.user_id);
    }
  }

  private publishAvatarStatus(userId: string): void {
    const status = this.getAvatarStatus(userId);
    this.events.publish(userId, "avatar_status", status as unknown as Record<string, unknown>);
  }

  private attachSubagents(activity: ActivityRun): ActivityRunWithSubagents {
    const subagents = activity.worker_ids
      .map((id) => this.workers.get(id))
      .filter((w): w is SubAgentWorker => Boolean(w))
      .map((w) => this.cloneWorker(w));
    return {
      ...activity,
      main_steps: activity.main_steps.map((s) => ({ ...s })),
      worker_ids: [...activity.worker_ids],
      sources: activity.sources ? [...activity.sources] : [],
      created_files: activity.created_files ? [...activity.created_files] : [],
      subagents,
    };
  }

  private cloneWorker(w: SubAgentWorker): SubAgentWorker {
    return {
      ...w,
      steps: w.steps.map((s) => ({
        ...s,
        ...(s.sources ? { sources: [...s.sources] } : {}),
        ...(s.fetched_page ? { fetched_page: { ...s.fetched_page } } : {}),
      })),
      steering_queue: [...w.steering_queue],
      sources: [...w.sources],
    };
  }

  private load(): void {
    if (!this.storePath || !fs.existsSync(this.storePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.storePath, "utf8")) as PersistedWorkerState;
      const now = new Date().toISOString();
      if (Array.isArray(parsed.activities)) {
        for (const a of parsed.activities) {
          if (a.status === "running") {
            a.status = "stopped";
            a.completed_at = a.completed_at ?? now;
            a.subtitle = "服务重启后已中止";
          }
          this.activities.set(a.id, a);
        }
      }
      if (Array.isArray(parsed.workers)) {
        for (const w of parsed.workers) {
          if (w.status === "running") {
            w.status = "stopped";
            w.completed_at = w.completed_at ?? now;
            w.current_subtitle = "服务重启后已中止";
          }
          this.workers.set(w.id, w);
        }
      }
    } catch {}
  }

  private persist(): void {
    if (!this.storePath) return;
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      // Minor #4 fix: NEVER persist Incognito activity/worker metadata (goal, summary, steps) to host disk!
      const activitiesArr = [...this.activities.values()].filter((a) => !a.incognito).slice(-200);
      const keepActIds = new Set(activitiesArr.map((a) => a.id));
      const workersArr = [...this.workers.values()].filter(
        (w) => !w.incognito && keepActIds.has(w.activity_id),
      );
      const payload: PersistedWorkerState = { activities: activitiesArr, workers: workersArr };
      const tmp = `${this.storePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
      fs.renameSync(tmp, this.storePath);
    } catch {}
  }
}
