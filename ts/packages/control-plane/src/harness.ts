import { CDPClient, discoverPageTarget } from "./cdp-client.ts";
import type { BrowserCellEndpoint, CDPProxyClient, SandboxdClient } from "./index.ts";
import { AGENT_TOOLS, type ChatMessage, type LLMProvider } from "./llm.ts";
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
  tool_traces: TurnToolTrace[];
  takeover_requested: boolean;
  takeover_reason?: string;
  spaces_created: string[];
}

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

  constructor(
    private readonly sandboxd: SandboxdClient,
    public readonly llm: LLMProvider,
    private readonly cdpProxy?: CDPProxyClient,
    private readonly scheduler?: ExternalScheduler,
  ) {}

  getHistory(userId: string): ChatMessage[] {
    return this.histories.get(userId) ?? [];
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

    // 5. Prune stale pre-takeover failed retries from conversation history and inject observation
    const hist = this.histories.get(userId) ?? [];
    const beforeLen = hist.length;
    const pruned = hist.filter(
      (m) => !(m.role === "tool" && (m.content.includes("CONTROL_OWNED_BY_HUMAN") || m.content.includes("Login and MFA"))),
    );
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

  async runTurn(userId: string, prompt: string, maxSteps = 8): Promise<AgentTurnResult> {
    await this.ensureWorkspaceBootstrapped(userId);

    let history = this.histories.get(userId);
    if (!history) {
      history = [
        {
          role: "system",
          content:
            "You are an enterprise Personal Agent operating inside a dedicated Linux microVM. Use tools to inspect/edit files under /home/agent/workspace, execute code, publish HTML previews to /home/agent/spaces, schedule background tasks, or use the isolated Browser Cell.",
        },
      ];
      this.histories.set(userId, history);
    }
    history.push({ role: "user", content: prompt });

    const traces: TurnToolTrace[] = [];
    const spacesCreated: string[] = [];
    let takeoverRequested = false;
    let takeoverReason: string | undefined;
    let finalReply = "";

    for (let i = 0; i < maxSteps; i++) {
      const resp = await this.llm.complete(history, AGENT_TOOLS);
      if (resp.tool_calls.length === 0) {
        finalReply = resp.content;
        history.push({ role: "assistant", content: finalReply });
        break;
      }

      history.push({ role: "assistant", content: resp.content, tool_calls: resp.tool_calls });

      for (const tc of resp.tool_calls) {
        const resultStr = await this.executeTool(userId, tc.name, tc.arguments, spacesCreated, (reason) => {
          takeoverRequested = true;
          takeoverReason = reason;
        });
        traces.push({ tool: tc.name, args: tc.arguments, result: resultStr });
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
