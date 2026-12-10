import { CDPClient, discoverPageTarget } from "./cdp-client.ts";
import type { BrowserCellEndpoint, CDPProxyClient, SandboxdClient } from "./index.ts";
import { AGENT_TOOLS, type ChatMessage, type LLMProvider, type LLMUsage } from "./llm.ts";
import type { ExternalScheduler } from "./scheduler.ts";

export interface TurnToolTrace {
  tool: string;
  args: Record<string, unknown>;
  result: string;
}

export interface AgentTurnResult {
  user_id: string;
  reply: string;
  provider: string;
  model: string;
  api_mode?: string;
  response_ids: string[];
  usage: LLMUsage;
  tool_traces: TurnToolTrace[];
  takeover_requested: boolean;
  takeover_reason?: string;
  spaces_created: string[];
}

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

export class AgentHarness {
  private histories = new Map<string, ChatMessage[]>();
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

  getHistory(userId: string): ChatMessage[] {
    return this.histories.get(userId) ?? [];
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

  async ensureWorkspaceBootstrapped(userId: string): Promise<void> {
    if (this.initializedWorkspaces.has(userId)) return;
    try {
      await this.sandboxd.getSandbox(userId);
    } catch {
      await this.sandboxd.createSandbox({ sandbox_id: userId, user_id: userId, vcpus: 2, memory_mib: 1024 });
    }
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
    // Reconnect CDP client cleanly through host cdp-proxy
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

  async requestTakeover(userId: string, reason: string): Promise<{ mode: string; reason: string }> {
    if (!this.cdpProxy) {
      throw new Error("cdp-proxy not configured");
    }
    // AGENT_ACTIVE -> PAUSING_AGENT -> HUMAN_TAKEOVER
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
  async handbackToAgent(userId: string): Promise<HandbackResult> {
    if (!this.cdpProxy) {
      throw new Error("cdp-proxy not configured");
    }
    // 1. Transition HUMAN_TAKEOVER -> SYNCING_STATE (triggers host RFB modifier keyUp + pointer release)
    await this.cdpProxy.setMode("SYNCING_STATE");
    const stateDuringSync = await this.cdpProxy.getState();

    // 2. Reconcile active tab from Chromium /json/list via cdp-proxy
    const target = await discoverPageTarget(this.cdpProxy.baseUrl);
    const oldClient = this.cdpClients.get(userId);
    if (oldClient) {
      await oldClient.close();
      this.cdpClients.delete(userId);
    }

    // 3. Switch back to AGENT_ACTIVE so CDP Runtime.evaluate & Page.captureScreenshot succeed
    await this.cdpProxy.setMode("AGENT_ACTIVE");

    const client = new CDPClient(target.webSocketDebuggerUrl!);
    await client.connect();
    this.cdpClients.set(userId, client);

    // 4. Wait for page stabilization & capture fresh AXTree + screenshot
    await client.waitForLoad(4000);
    const snap = await client.getPageSnapshot();
    const shotB64 = await client.screenshotBase64();

    // 5. Prune stale pre-takeover failed retries (CONTROL_OWNED_BY_HUMAN) cleanly while preserving call/output pairing
    const hist = this.histories.get(userId) ?? [];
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
    this.histories.set(userId, pruned);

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
    await this.ensureWorkspaceBootstrapped(userId);

    let history = this.histories.get(userId);
    if (!history) {
      history = [
        {
          role: "system",
          content: AGENT_SYSTEM_PROMPT,
        },
      ];
      this.histories.set(userId, history);
    }
    history.push({ role: "user", content: prompt });

    const telemetry = this.getOrCreateTelemetry(userId);
    telemetry.turns_executed += 1;
    const turnNumber = telemetry.turns_executed;

    const traces: TurnToolTrace[] = [];
    const spacesCreated: string[] = [];
    const responseIds: string[] = [];
    const turnUsage: LLMUsage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
    let apiMode: string | undefined = this.llm.apiMode;
    let takeoverRequested = false;
    let takeoverReason: string | undefined;
    let finalReply = "";

    for (let i = 0; i < maxSteps; i++) {
      const resp = await this.llm.complete(history, AGENT_TOOLS);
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
        const resultStr = await this.executeTool(userId, tc.name, tc.arguments, spacesCreated, (reason) => {
          takeoverRequested = true;
          takeoverReason = reason;
        });
        traces.push({ tool: tc.name, args: tc.arguments, result: resultStr });
        telemetry.tool_calls_executed.push({ turn: turnNumber, tool: tc.name, args: tc.arguments });
        history.push({ role: "tool", tool_call_id: tc.id, name: tc.name, content: resultStr });
      }

      if (takeoverRequested) {
        finalReply = `Paused for human takeover: ${takeoverReason}`;
        history.push({ role: "assistant", content: finalReply });
        break;
      }
    }

    return {
      user_id: userId,
      reply: finalReply,
      provider: this.llm.name,
      model: this.llm.model,
      api_mode: apiMode,
      response_ids: responseIds,
      usage: turnUsage,
      tool_traces: traces,
      takeover_requested: takeoverRequested,
      takeover_reason: takeoverReason,
      spaces_created: spacesCreated,
    };
  }

  private async executeTool(
    userId: string,
    toolName: string,
    args: Record<string, unknown>,
    spacesCreated: string[],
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
          const r = await this.sandboxd.writeFile(userId, String(args.path ?? ""), String(args.content ?? ""));
          return JSON.stringify({ path: args.path, written: r.written });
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
          return JSON.stringify({ ok: true, file: fullPath, preview_url: `/spaces/${userId}/${fileName}` });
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
          await this.requestTakeover(userId, reason);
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
