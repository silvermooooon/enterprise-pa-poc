import crypto from "node:crypto";
import path from "node:path";
import { CDPClient, discoverPageTarget } from "./cdp-client.ts";
import type { BrowserCellEndpoint, CDPProxyClient, SandboxdClient } from "./index.ts";
import { AGENT_TOOLS, type ChatMessage, type LLMProvider, type LLMUsage } from "./llm.ts";
import type { ExternalScheduler } from "./scheduler.ts";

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
  | { type: "takeover"; reason: string; status: "PENDING" | "COMPLETED" };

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
}

export interface ThreadSummary {
  id: string;
  user_id: string;
  title: string;
  is_main: boolean;
  created_at: string;
  updated_at: string;
  message_count: number;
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
  "You are an enterprise Personal Agent operating inside a dedicated, hardware-isolated Linux microVM for this user.",
  "Operational guidelines:",
  "- Use read_file, write_file, list_files, and shell_exec to inspect data, write and execute code or scripts (Node.js is available as `node`), and persist files under /home/agent/workspace.",
  "- Use create_space_preview to publish HTML dashboards or previews under /home/agent/spaces/<name>.html.",
  "- When asked to edit or append to an existing file, read it first with read_file and preserve all existing content and metrics.",
  "- If you are executing a triggered scheduled/background cron job, perform the requested action immediately using workspace tools—do NOT call schedule_task to re-schedule it.",
  "- For browser tasks, use browser_navigate to open the requested URL and browser_snapshot to inspect the loaded page.",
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
  private cdpClients = new Map<string, CDPClient>();
  private initializedWorkspaces = new Set<string>();
  private telemetry = new Map<string, HarnessTelemetry>();

  constructor(
    private readonly sandboxd: SandboxdClient,
    public readonly llm: LLMProvider,
    private readonly cdpProxy?: CDPProxyClient,
    private readonly scheduler?: ExternalScheduler,
  ) {}

  private ensureUserThreads(userId: string): Map<string, ThreadState> {
    let map = this.threadsByUser.get(userId);
    if (!map) {
      map = new Map<string, ThreadState>();
      const now = new Date().toISOString();
      map.set("main", {
        id: "main",
        user_id: userId,
        title: "主聊天",
        is_main: true,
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
        title: id === "main" ? "主聊天" : `支线对话`,
        is_main: id === "main",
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
      created_at: t.created_at,
      updated_at: t.updated_at,
      message_count: t.turns.length,
    };
  }

  listThreads(userId: string): ThreadSummary[] {
    const map = this.ensureUserThreads(userId);
    const all = [...map.values()];
    all.sort((a, b) => {
      if (a.is_main && !b.is_main) return -1;
      if (!a.is_main && b.is_main) return 1;
      return b.updated_at.localeCompare(a.updated_at);
    });
    return all.map((t) => this.toThreadSummary(t));
  }

  createThread(userId: string, title?: string): ThreadSummary {
    const map = this.ensureUserThreads(userId);
    const sideCount = [...map.values()].filter((t) => !t.is_main).length + 1;
    const id = `side_${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();
    const rec: ThreadState = {
      id,
      user_id: userId,
      title: title?.trim() || `支线对话 #${sideCount}`,
      is_main: false,
      created_at: now,
      updated_at: now,
      history: [{ role: "system", content: AGENT_SYSTEM_PROMPT }],
      turns: [],
    };
    map.set(id, rec);
    return this.toThreadSummary(rec);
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

    await this.ensureWorkspaceBootstrapped(userId, (msg) => emit({ event: "status", data: { message: msg } }));

    const thread = this.getOrCreateThread(userId, threadId);
    const history = thread.history;
    const promptWithAttachments =
      attachments.length > 0 && !prompt.includes(attachments[0])
        ? `${prompt}\n\n[已上传工作区文件: ${attachments.map((a) => `/home/agent/workspace/${a}`).join(", ")}]`
        : prompt;
    history.push({ role: "user", content: promptWithAttachments });

    // Auto-title Side Chat on first user message if it still has a generic default title
    if (!thread.is_main && thread.turns.length === 0 && /^支线对话/.test(thread.title) && prompt.trim()) {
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
        resp = await this.llm.complete(history, AGENT_TOOLS, { signal: opts?.signal });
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
        history.push({
          role: "assistant",
          content: finalReply,
          ...(resp.raw_output_items ? { raw_output_items: resp.raw_output_items } : {}),
        });
        break;
      }

      history.push({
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
          tc.name,
          tc.arguments,
          spacesCreated,
          recordArtifact,
          (reason) => {
            takeoverRequested = true;
            takeoverReason = reason;
            emit({ event: "takeover_required", data: { reason } });
          },
        );
        const durationMs = Date.now() - stepStart;
        const { ok, summary } = summarizeToolResult(tc.name, resultStr);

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
        history.push({ role: "tool", tool_call_id: tc.id, name: tc.name, content: resultStr });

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
        history.push({ role: "assistant", content: finalReply });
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
      ...(aborted ? { aborted: true } : {}),
    };

    thread.turns.push(structuredTurn);
    thread.updated_at = completedAt;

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
    toolName: string,
    args: Record<string, unknown>,
    spacesCreated: string[],
    recordArtifact: (art: TurnArtifact) => void,
    onTakeover: (reason: string) => void,
  ): Promise<string> {
    try {
      switch (toolName) {
        case "shell_exec": {
          const res = await this.sandboxd.exec(userId, {
            shell: true,
            cmd: String(args.cmd ?? ""),
            cwd: args.cwd ? String(args.cwd) : "/home/agent/workspace",
          });
          return JSON.stringify(res);
        }
        case "read_file": {
          const content = await this.sandboxd.readFile(userId, String(args.path ?? ""));
          return JSON.stringify({ path: args.path, content });
        }
        case "write_file": {
          const fp = String(args.path ?? "");
          const r = await this.sandboxd.writeFile(userId, fp, String(args.content ?? ""));
          if (fp.startsWith("/home/agent/workspace/")) {
            const name = path.posix.basename(fp);
            recordArtifact({ kind: "file", path: fp, name });
          }
          return JSON.stringify({ path: fp, written: r.written });
        }
        case "list_files": {
          const r = await this.sandboxd.listDir(userId, String(args.path ?? "/home/agent/workspace"));
          return JSON.stringify(r);
        }
        case "create_space_preview": {
          const rawName = String(args.name ?? "space").replace(/[^a-zA-Z0-9._-]/g, "");
          const fileName = rawName.endsWith(".html") ? rawName : `${rawName}.html`;
          const fullPath = `/home/agent/spaces/${fileName}`;
          await this.sandboxd.writeFile(userId, fullPath, String(args.html ?? ""));
          spacesCreated.push(fileName);
          const previewUrl = `/spaces/${encodeURIComponent(userId)}/${encodeURIComponent(fileName)}`;
          recordArtifact({ kind: "space", path: fullPath, name: fileName, preview_url: previewUrl });
          return JSON.stringify({ ok: true, file: fullPath, preview_url: previewUrl });
        }
        case "browser_navigate": {
          const cdp = await this.getOrConnectCDP(userId);
          await cdp.navigate(String(args.url ?? "about:blank"));
          return JSON.stringify({ ok: true, navigated: args.url });
        }
        case "browser_snapshot": {
          const cdp = await this.getOrConnectCDP(userId);
          const snap = await cdp.getPageSnapshot();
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
            name: String(args.name ?? "scheduled-task"),
            prompt: String(args.prompt ?? ""),
            delay_ms: Number(args.delay_ms ?? 5000),
          });
          return JSON.stringify(rec);
        }
        default:
          return JSON.stringify({ error: `unknown tool: ${toolName}` });
      }
    } catch (err) {
      return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
    }
  }
}
