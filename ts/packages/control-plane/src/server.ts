import http from "node:http";
import path from "node:path";
import { UserEventBus, type UserEventEnvelope } from "./events.ts";
import { AgentHarness } from "./harness.ts";
import { CDPProxyClient, SandboxdClient, SentinelClient } from "./index.ts";
import {
  MockLLMProvider,
  OpenAICompatibleProvider,
  createLLMProviderFromEnv,
  type LLMProvider,
  type OpenAIApiMode,
} from "./llm.ts";
import { ExternalScheduler } from "./scheduler.ts";

export interface ControlPlaneOptions {
  port: number;
  host?: string;
  sandboxdUrl: string;
  sentinelAdminUrl?: string;
  cdpProxyUrl?: string;
  scheduleStorePath?: string;
  defaultIdleSuspendMs?: number;
  llm?: LLMProvider;
}

export interface RunningControlPlane {
  baseUrl: string;
  server: http.Server;
  harness: AgentHarness;
  scheduler: ExternalScheduler;
  events: UserEventBus;
  sandboxd: SandboxdClient;
  sentinel?: SentinelClient;
  cdpProxy?: CDPProxyClient;
  close: () => Promise<void>;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Type, Last-Event-ID",
  "Access-Control-Expose-Headers": "X-API-Version, X-Client-Type",
};

function resolveClientType(req: http.IncomingMessage, url: URL): string {
  const raw = String(req.headers["x-client-type"] ?? url.searchParams.get("client_type") ?? "web")
    .trim()
    .toLowerCase();
  if (raw === "web" || raw === "desktop" || raw === "mobile") return raw;
  return raw || "web";
}

async function readJsonBody<T = Record<string, unknown>>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {} as T;
  return JSON.parse(raw) as T;
}

function sendJson(res: http.ServerResponse, status: number, data: unknown, clientType = "web"): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...CORS_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "X-API-Version": "v1",
    "X-Client-Type": clientType,
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sanitizeUploadFilename(raw: string): string {
  const base = path.posix.basename(raw.replace(/\\/g, "/")).trim();
  const cleaned = base.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, "_").replace(/^\.+/, "");
  return cleaned || `upload_${Date.now()}.txt`;
}

function writeSSE(res: http.ServerResponse, event: string, data: unknown, id?: number): void {
  if (res.writableEnded || res.destroyed) return;
  let chunk = "";
  if (id !== undefined) chunk += `id: ${id}\n`;
  chunk += `event: ${event}\n`;
  chunk += `data: ${JSON.stringify(data)}\n\n`;
  res.write(chunk);
}

export async function startControlPlaneServer(opts: ControlPlaneOptions): Promise<RunningControlPlane> {
  const host = opts.host ?? "127.0.0.1";
  const sandboxd = new SandboxdClient(opts.sandboxdUrl);
  const sentinel = opts.sentinelAdminUrl ? new SentinelClient(opts.sentinelAdminUrl) : undefined;
  const cdpProxy = opts.cdpProxyUrl ? new CDPProxyClient(opts.cdpProxyUrl) : undefined;
  const initialLlm = opts.llm ?? createLLMProviderFromEnv();
  const events = new UserEventBus(250);

  // Runtime settings state (API key stored privately in memory only; never echoed back in responses)
  let storedOpenAiKey = process.env.OPENAI_API_KEY ?? "";
  let runtimeSettings = {
    provider: initialLlm.name,
    model: initialLlm.model,
    api_mode: initialLlm.apiMode ?? initialLlm.name,
    base_url: (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, ""),
    auto_suspend_seconds: Math.max(1, Math.round((opts.defaultIdleSuspendMs ?? 1500) / 1000)),
  };

  let harnessRef!: AgentHarness;
  const scheduler = new ExternalScheduler(
    sandboxd,
    async (userId, prompt) => {
      const turn = await harnessRef.runTurn(userId, prompt);
      return turn.reply;
    },
    opts.scheduleStorePath,
    opts.defaultIdleSuspendMs ?? 1500,
    (ev) => {
      events.publish(ev.user_id, "schedule_run", {
        kind: ev.kind,
        schedule_id: ev.schedule_id,
        schedule_name: ev.schedule_name,
        run: ev.run,
      });
      if (ev.kind === "run_started") {
        events.publish(ev.user_id, "vm_state", { state: "RUNNING", source: "scheduler" });
      } else if (ev.kind === "auto_suspended") {
        events.publish(ev.user_id, "vm_state", { state: "SUSPENDED_WARM", host_rss_bytes: 0, source: "scheduler" });
      }
    },
  );
  const harness = new AgentHarness(sandboxd, initialLlm, cdpProxy, scheduler);
  harnessRef = harness;
  scheduler.start(200);

  const getPublicSettings = () => ({
    provider: harness.llm.name,
    model: harness.llm.model,
    api_mode: harness.llm.apiMode ?? harness.llm.name,
    base_url: runtimeSettings.base_url,
    auto_suspend_seconds: runtimeSettings.auto_suspend_seconds,
    has_api_key: Boolean(storedOpenAiKey),
  });

  // Lightweight state-change watcher for connected SSE subscribers
  const lastApprovalSnapshot = new Map<string, string>();
  const lastVmStateSnapshot = new Map<string, string>();
  const watcherTimer = setInterval(async () => {
    const activeUsers = events.activeUserIds();
    if (activeUsers.length === 0) return;

    if (sentinel) {
      try {
        const { approvals } = await sentinel.listApprovals();
        for (const uid of activeUsers) {
          const userApprovals = approvals.filter((a) => a.user_id === uid || a.sandbox_id === uid);
          const sig = JSON.stringify(userApprovals.map((a) => `${a.id}:${a.status}`).sort());
          if (lastApprovalSnapshot.get(uid) !== sig) {
            lastApprovalSnapshot.set(uid, sig);
            events.publish(uid, "approval_update", {
              pending_count: userApprovals.filter((a) => a.status === "PENDING").length,
              approvals: userApprovals,
            });
          }
        }
      } catch {}
    }

    try {
      const { sandboxes } = await sandboxd.listSandboxes();
      for (const uid of activeUsers) {
        const vm = sandboxes.find((s) => s.sandbox_id === uid);
        const sig = vm ? `${vm.state}:${vm.host_pid}:${vm.resume_duration_ms}` : "COLD";
        if (lastVmStateSnapshot.get(uid) !== sig) {
          lastVmStateSnapshot.set(uid, sig);
          events.publish(uid, "vm_state", {
            state: vm?.state ?? "COLD",
            host_pid: vm?.host_pid ?? 0,
            host_rss_bytes: vm?.host_rss_bytes ?? 0,
            boot_duration_ms: vm?.boot_duration_ms ?? 0,
            resume_duration_ms: vm?.resume_duration_ms ?? 0,
          });
        }
      }
    } catch {}
  }, 1000);
  watcherTimer.unref();

  const handleUserEventsSSE = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    userId: string,
    clientType: string,
  ) => {
    const lastIdRaw = req.headers["last-event-id"] ?? url.searchParams.get("last_event_id") ?? "0";
    const lastEventId = Number.parseInt(String(Array.isArray(lastIdRaw) ? lastIdRaw[0] : lastIdRaw), 10) || 0;

    res.writeHead(200, {
      ...CORS_HEADERS,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-API-Version": "v1",
      "X-Client-Type": clientType,
    });
    res.flushHeaders?.();

    if (lastEventId > 0) {
      const missed = events.getSince(userId, lastEventId);
      for (const ev of missed) {
        writeSSE(res, ev.type, ev, ev.id);
      }
    }

    writeSSE(res, "connected", {
      user_id: userId,
      client_type: clientType,
      api_version: "v1",
      replayed_from: lastEventId,
      latest_event_id: events.getLatestEventId(userId),
    });

    const unsubscribe = events.subscribe(userId, (ev: UserEventEnvelope) => {
      writeSSE(res, ev.type, ev, ev.id);
    });

    const keepalive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(": ping\n\n");
      }
    }, 15_000);
    keepalive.unref();

    res.on("close", () => {
      clearInterval(keepalive);
      unsubscribe();
    });
  };

  const handleUnifiedSearch = async (userId: string, rawQuery: string) => {
    const q = rawQuery.trim().toLowerCase();
    const threads = harness
      .listThreads(userId, true)
      .filter((t) => !q || t.title.toLowerCase().includes(q) || t.id.toLowerCase().includes(q));
    const schedules = scheduler
      .list()
      .filter(
        (s) =>
          s.user_id === userId &&
          (!q || s.name.toLowerCase().includes(q) || s.prompt.toLowerCase().includes(q)),
      );
    let spaces: Awaited<ReturnType<AgentHarness["listSpaces"]>> = [];
    try {
      spaces = (await harness.listSpaces(userId)).filter(
        (sp) => !q || sp.name.toLowerCase().includes(q) || sp.filename.toLowerCase().includes(q),
      );
    } catch {}
    let files: Array<{ name: string; path: string; size: number; is_dir: boolean }> = [];
    try {
      const listed = await sandboxd.listDir(userId, "/home/agent/workspace");
      files = listed.entries
        .filter((e) => !e.is_dir && (!q || e.name.toLowerCase().includes(q)))
        .map((e) => ({
          name: e.name,
          path: `/home/agent/workspace/${e.name}`,
          size: e.size,
          is_dir: e.is_dir,
        }));
    } catch {}
    return { query: rawQuery, threads, spaces, schedules, files };
  };

  const handleUserSubRoute = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    method: string,
    userId: string,
    sub: string,
    clientType: string,
  ): Promise<boolean> => {
    // Per-user resumable SSE event stream
    if (method === "GET" && sub === "events") {
      handleUserEventsSSE(req, res, url, userId, clientType);
      return true;
    }

    // Unified Search
    if (method === "GET" && sub === "search") {
      const q = url.searchParams.get("q") ?? "";
      sendJson(res, 200, await handleUnifiedSearch(userId, q), clientType);
      return true;
    }

    // Abort active streaming chat turn
    if (method === "POST" && sub === "chat/abort") {
      const body = await readJsonBody<{ thread_id?: string }>(req);
      const aborted = harness.abortTurn(userId, body.thread_id);
      sendJson(res, 200, { ok: true, aborted }, clientType);
      return true;
    }

    // Multi-Thread / Side Chats
    if (method === "GET" && sub === "threads") {
      const includeArchived =
        url.searchParams.get("includeArchived") === "true" ||
        url.searchParams.get("include_archived") === "true";
      sendJson(res, 200, { threads: harness.listThreads(userId, includeArchived) }, clientType);
      return true;
    }
    if (method === "POST" && sub === "threads") {
      const body = await readJsonBody<{ title?: string }>(req);
      const created = harness.createThread(userId, body.title);
      events.publish(userId, "thread_updated", { thread_id: created.id, action: "created", title: created.title });
      sendJson(res, 200, created, clientType);
      return true;
    }

    const threadIdMatch = /^threads\/([^/]+)$/.exec(sub);
    if (method === "PATCH" && threadIdMatch) {
      const threadId = decodeURIComponent(threadIdMatch[1]);
      const body = await readJsonBody<{ title?: string; pinned?: boolean; archived?: boolean; unread_count?: number }>(
        req,
      );
      const updated = harness.updateThread(userId, threadId, body);
      if (!updated) {
        sendJson(res, 404, { error: `Thread ${threadId} not found` }, clientType);
        return true;
      }
      events.publish(userId, "thread_updated", {
        thread_id: updated.id,
        action: "updated",
        title: updated.title,
        pinned: updated.pinned,
        archived: updated.archived,
      });
      sendJson(res, 200, updated, clientType);
      return true;
    }
    if (method === "DELETE" && threadIdMatch) {
      const threadId = decodeURIComponent(threadIdMatch[1]);
      const ok = harness.deleteThread(userId, threadId);
      if (ok) {
        events.publish(userId, "thread_updated", { thread_id: threadId, action: "deleted" });
      }
      sendJson(res, 200, { ok }, clientType);
      return true;
    }

    const threadMessagesMatch = /^threads\/([^/]+)\/messages$/.exec(sub);
    if (method === "GET" && threadMessagesMatch) {
      const threadId = decodeURIComponent(threadMessagesMatch[1]);
      harness.updateThread(userId, threadId, { unread_count: 0 });
      sendJson(
        res,
        200,
        {
          thread: harness.getThreadSummary(userId, threadId),
          turns: harness.getThreadTurns(userId, threadId),
          messages: harness.getHistory(userId, threadId),
        },
        clientType,
      );
      return true;
    }

    const threadChatStreamMatch = /^threads\/([^/]+)\/chat\/stream$/.exec(sub);
    if (method === "POST" && threadChatStreamMatch) {
      const threadId = decodeURIComponent(threadChatStreamMatch[1]);
      const body = await readJsonBody<{ prompt?: string; attachments?: string[] }>(req);
      const prompt = String(body.prompt ?? "");
      const attachments = Array.isArray(body.attachments) ? body.attachments.map(String) : [];

      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        "X-API-Version": "v1",
        "X-Client-Type": clientType,
      });
      res.flushHeaders?.();

      const ac = new AbortController();
      const unregisterAbort = harness.registerTurnAbort(userId, threadId, ac);
      res.on("close", () => {
        if (!res.writableEnded) {
          ac.abort();
        }
      });

      try {
        const result = await harness.runTurnInThread(userId, threadId, prompt, {
          attachments,
          signal: ac.signal,
          onEvent: (evt) => {
            writeSSE(res, evt.event, evt.data);
          },
        });
        events.publish(userId, "thread_updated", {
          thread_id: threadId,
          turn_id: result.turn_id,
          takeover_requested: result.takeover_requested,
        });
        if (result.takeover_requested) {
          events.publish(userId, "browser_state", {
            mode: "HUMAN_TAKEOVER",
            reason: result.takeover_reason ?? "Human authentication required",
            active_task: harness.getActiveBrowserTask(userId),
          });
        }
        for (const art of result.artifacts) {
          if (art.kind === "space") {
            events.publish(userId, "space_updated", { action: "created", path: art.path, name: art.name });
          } else {
            events.publish(userId, "file_updated", { action: "written", path: art.path, name: art.name });
          }
        }
      } catch (err) {
        writeSSE(res, "error", { error: err instanceof Error ? err.message : String(err) });
      } finally {
        unregisterAbort();
        if (!res.writableEnded) {
          res.end();
        }
      }
      return true;
    }

    const threadChatSyncMatch = /^threads\/([^/]+)\/chat$/.exec(sub);
    if (method === "POST" && threadChatSyncMatch) {
      const threadId = decodeURIComponent(threadChatSyncMatch[1]);
      const body = await readJsonBody<{ prompt?: string; attachments?: string[] }>(req);
      const turn = await harness.runTurnInThread(userId, threadId, String(body.prompt ?? ""), {
        attachments: Array.isArray(body.attachments) ? body.attachments.map(String) : [],
      });
      events.publish(userId, "thread_updated", { thread_id: threadId, turn_id: turn.turn_id });
      sendJson(res, 200, turn, clientType);
      return true;
    }

    // Legacy main-thread chat & messages
    if (method === "POST" && sub === "chat") {
      const body = await readJsonBody<{ prompt?: string; attachments?: string[] }>(req);
      const turn = await harness.runTurnInThread(userId, "main", String(body.prompt ?? ""), {
        attachments: Array.isArray(body.attachments) ? body.attachments.map(String) : [],
      });
      events.publish(userId, "thread_updated", { thread_id: "main", turn_id: turn.turn_id });
      sendJson(res, 200, turn, clientType);
      return true;
    }
    if (method === "GET" && sub === "messages") {
      sendJson(
        res,
        200,
        {
          thread: harness.getThreadSummary(userId, "main"),
          turns: harness.getThreadTurns(userId, "main"),
          messages: harness.getHistory(userId, "main"),
        },
        clientType,
      );
      return true;
    }

    // Connectors / Surrogate Token policy metadata (zero secrets!)
    if (method === "GET" && sub === "connectors") {
      const [bindingsResp, auditResp, rulesResp] = await Promise.all([
        sentinel ? sentinel.listBindings(userId) : Promise.resolve({ bindings: [] }),
        sentinel ? sentinel.audit().catch(() => ({ events: [] })) : Promise.resolve({ events: [] }),
        sentinel ? sentinel.listAllowRules() : Promise.resolve({ rules: [] }),
      ]);
      sendJson(
        res,
        200,
        {
          user_id: userId,
          connectors: bindingsResp.bindings,
          allow_rules: rulesResp.rules.filter((r) => r.user_id === userId || r.sandbox_id === userId),
          audit_events: (auditResp.events as Array<{ user_id?: string; sandbox_id?: string }>)
            .filter((e) => !e.user_id || e.user_id === userId || e.sandbox_id === userId)
            .slice(-30),
        },
        clientType,
      );
      return true;
    }

    const connPolicyMatch = /^connectors\/([^/]+)\/policy$/.exec(sub);
    if (method === "PATCH" && connPolicyMatch) {
      if (!sentinel) {
        sendJson(res, 400, { error: "Sentinel proxy not configured" }, clientType);
        return true;
      }
      const tokenId = decodeURIComponent(connPolicyMatch[1]);
      const body = await readJsonBody<{ policy?: string }>(req);
      const policy = String(body.policy ?? "").toUpperCase();
      if (policy !== "ALLOW" && policy !== "ESCALATE" && policy !== "DENY") {
        sendJson(res, 400, { error: "policy must be ALLOW, ESCALATE, or DENY" }, clientType);
        return true;
      }
      const updated = await sentinel.updateBindingPolicy(tokenId, policy);
      events.publish(userId, "connector_updated", { token_id: tokenId, policy: updated.policy });
      sendJson(res, 200, updated, clientType);
      return true;
    }

    // Spaces (persistent in MicroVM /home/agent/spaces/ & /home/agent/workspace/spaces/)
    if (method === "GET" && sub === "spaces") {
      const spaces = await harness.listSpaces(userId);
      sendJson(res, 200, { spaces }, clientType);
      return true;
    }
    if (method === "POST" && sub === "spaces") {
      const body = await readJsonBody<{ name?: string; content?: string; html?: string; format?: "html" | "md" }>(req);
      const format = body.format === "md" ? "md" : "html";
      const created = await harness.createSpace(
        userId,
        String(body.name ?? `space-${Date.now()}`),
        String(body.content ?? body.html ?? ""),
        format,
      );
      events.publish(userId, "space_updated", { action: "created", space: created });
      sendJson(res, 200, created, clientType);
      return true;
    }

    // Direct Workspace File Upload
    if (method === "POST" && sub === "files/upload") {
      const body = await readJsonBody<{ filename?: string; content_base64?: string; content?: string }>(req);
      const safeName = sanitizeUploadFilename(String(body.filename ?? "upload.txt"));
      const targetPath = `/home/agent/workspace/${safeName}`;
      await harness.ensureWorkspaceBootstrapped(userId);
      const payload =
        typeof body.content_base64 === "string"
          ? Buffer.from(body.content_base64, "base64")
          : Buffer.from(String(body.content ?? ""), "utf8");
      const written = await sandboxd.writeFile(userId, targetPath, payload);
      events.publish(userId, "file_updated", { action: "uploaded", path: targetPath, name: safeName, size: written.written });
      sendJson(res, 200, { path: targetPath, name: safeName, size: written.written }, clientType);
      return true;
    }

    // Files list / read / content / write / delete
    if (method === "GET" && sub === "files") {
      const dir = url.searchParams.get("path") || "/home/agent/workspace";
      sendJson(res, 200, await sandboxd.listDir(userId, dir), clientType);
      return true;
    }
    if (method === "DELETE" && sub === "files") {
      const fp = url.searchParams.get("path") || "";
      const result = await harness.deleteFile(userId, fp);
      events.publish(userId, "file_updated", { action: "deleted", path: result.path });
      sendJson(res, 200, result, clientType);
      return true;
    }
    if (method === "GET" && (sub === "files/read" || sub === "files/content")) {
      const fp = url.searchParams.get("path") || "";
      const content = await sandboxd.readFile(userId, fp);
      sendJson(res, 200, { path: fp, content }, clientType);
      return true;
    }
    if ((method === "POST" && sub === "files/write") || (method === "PUT" && sub === "files/content")) {
      const body = await readJsonBody<{ path?: string; content?: string }>(req);
      const fp = String(body.path ?? "");
      const out = await sandboxd.writeFile(userId, fp, String(body.content ?? ""));
      events.publish(userId, "file_updated", { action: "saved", path: fp, size: out.written });
      sendJson(res, 200, { path: fp, ...out }, clientType);
      return true;
    }

    // VM Lifecycle
    if (method === "POST" && sub === "vm/start") {
      const body = await readJsonBody<{ memory_mib?: number; vcpus?: number }>(req);
      const info = await sandboxd.createSandbox({
        sandbox_id: userId,
        user_id: userId,
        memory_mib: body.memory_mib ?? 1024,
        vcpus: body.vcpus ?? 2,
      });
      events.publish(userId, "vm_state", { state: info.state, boot_duration_ms: info.boot_duration_ms, host_rss_bytes: info.host_rss_bytes });
      sendJson(res, 200, info, clientType);
      return true;
    }
    if (method === "POST" && sub === "vm/suspend") {
      const info = await sandboxd.suspendSandbox(userId);
      events.publish(userId, "vm_state", { state: info.state, host_rss_bytes: info.host_rss_bytes });
      sendJson(res, 200, info, clientType);
      return true;
    }
    if (method === "POST" && sub === "vm/resume") {
      const info = await sandboxd.resumeSandbox(userId);
      events.publish(userId, "vm_state", { state: info.state, resume_duration_ms: info.resume_duration_ms, host_rss_bytes: info.host_rss_bytes });
      sendJson(res, 200, info, clientType);
      return true;
    }
    if (method === "POST" && sub === "exec") {
      const body = await readJsonBody<{ cmd?: string; cwd?: string }>(req);
      const out = await sandboxd.exec(userId, { shell: true, cmd: String(body.cmd ?? ""), cwd: body.cwd });
      sendJson(res, 200, out, clientType);
      return true;
    }

    // Browser Cell
    if (method === "POST" && sub === "browser/start") {
      const ep = await harness.ensureBrowserStarted(userId, false);
      const activeTask = harness.getActiveBrowserTask(userId);
      events.publish(userId, "browser_state", { mode: "AGENT_ACTIVE", browser_ready: ep.ok, active_task: activeTask });
      sendJson(res, 200, { ...ep, vnc_ws_url: cdpProxy?.vncWsUrl() ?? null, active_task: activeTask }, clientType);
      return true;
    }
    if (method === "POST" && sub === "browser/restart") {
      const ep = await harness.ensureBrowserStarted(userId, true);
      const activeTask = harness.getActiveBrowserTask(userId);
      events.publish(userId, "browser_state", { mode: "AGENT_ACTIVE", browser_ready: ep.ok, restarted: true, active_task: activeTask });
      sendJson(res, 200, { ...ep, vnc_ws_url: cdpProxy?.vncWsUrl() ?? null, active_task: activeTask }, clientType);
      return true;
    }
    if (method === "POST" && sub === "browser/takeover") {
      const body = await readJsonBody<{ reason?: string; thread_id?: string }>(req);
      const result = await harness.requestTakeover(userId, body.reason ?? "Manual user takeover", body.thread_id);
      events.publish(userId, "browser_state", { mode: result.mode, reason: result.reason, active_task: harness.getActiveBrowserTask(userId) });
      sendJson(res, 200, result, clientType);
      return true;
    }
    if (method === "POST" && sub === "browser/handback") {
      const body = await readJsonBody<{ thread_id?: string }>(req);
      const result = await harness.handbackToAgent(userId, body.thread_id);
      events.publish(userId, "browser_state", {
        mode: result.mode,
        active_tab_url: result.active_tab_url,
        active_tab_title: result.active_tab_title,
        active_task: harness.getActiveBrowserTask(userId),
      });
      sendJson(res, 200, result, clientType);
      return true;
    }
    if (method === "POST" && sub === "browser/navigate") {
      const body = await readJsonBody<{ action?: "goto" | "back" | "forward" | "reload"; url?: string }>(req);
      const action = body.action ?? (body.url ? "goto" : "reload");
      const out = await harness.navigateBrowser(userId, action, body.url);
      events.publish(userId, "browser_state", {
        action,
        url: out.url,
        title: out.title,
        active_task: harness.getActiveBrowserTask(userId),
      });
      sendJson(res, 200, out, clientType);
      return true;
    }
    if (method === "POST" && sub === "browser/stop") {
      const stopped = harness.stopBrowserTask(userId);
      events.publish(userId, "browser_state", { stopped: true, active_task: stopped });
      sendJson(res, 200, { ok: true, task: stopped }, clientType);
      return true;
    }
    if (method === "GET" && sub === "browser/state") {
      const st = cdpProxy ? await cdpProxy.getState() : null;
      sendJson(
        res,
        200,
        {
          endpoint: harness.getBrowserEndpoint(userId) ?? null,
          cdp_state: st,
          vnc_ws_url: cdpProxy?.vncWsUrl() ?? null,
          active_task: harness.getActiveBrowserTask(userId),
          tasks: harness.getBrowserTasks(userId),
        },
        clientType,
      );
      return true;
    }

    return false;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const clientType = resolveClientType(req, url);

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        ...CORS_HEADERS,
        "X-API-Version": "v1",
        "X-Client-Type": clientType,
      });
      res.end();
      return;
    }

    const rawPathname = url.pathname;
    // Canonical /api/v1/... and backward-compatible /api/... normalize to the same handler paths.
    const pathname = rawPathname.startsWith("/api/v1/")
      ? `/api/${rawPathname.slice("/api/v1/".length)}`
      : rawPathname;
    const method = req.method ?? "GET";
    const defaultUserId = url.searchParams.get("user_id") || "user_a";

    try {
      if (method === "GET" && pathname === "/healthz") {
        sendJson(
          res,
          200,
          {
            ok: true,
            service: "control-plane",
            api_version: "v1",
            llm_provider: harness.llm.name,
            llm_model: harness.llm.model,
          },
          clientType,
        );
        return;
      }

      if (method === "GET" && pathname === "/api/overview") {
        const [stats, list, approvals, browserState, allowRules] = await Promise.all([
          sandboxd.stats().catch(() => null),
          sandboxd.listSandboxes().catch(() => ({ sandboxes: [] })),
          sentinel ? sentinel.listApprovals().catch(() => ({ approvals: [] })) : Promise.resolve({ approvals: [] }),
          cdpProxy ? cdpProxy.getState().catch(() => null) : Promise.resolve(null),
          sentinel ? sentinel.listAllowRules() : Promise.resolve({ rules: [] }),
        ]);
        sendJson(
          res,
          200,
          {
            api_version: "v1",
            client_type: clientType,
            llm: { provider: harness.llm.name, model: harness.llm.model, api_mode: harness.llm.apiMode ?? harness.llm.name },
            settings: getPublicSettings(),
            pool_stats: stats,
            sandboxes: list.sandboxes,
            approvals: approvals.approvals,
            allow_rules: allowRules.rules,
            schedules: scheduler.list(),
            browser_state: browserState,
            active_browser_task: harness.getActiveBrowserTask(defaultUserId),
            browser_tasks: harness.getBrowserTasks(defaultUserId),
            cdp_proxy_url: opts.cdpProxyUrl ?? null,
            vnc_ws_url: cdpProxy ? cdpProxy.vncWsUrl() : null,
          },
          clientType,
        );
        return;
      }

      // Runtime Settings (safe — never returns API keys)
      if (method === "GET" && pathname === "/api/settings") {
        sendJson(res, 200, getPublicSettings(), clientType);
        return;
      }
      if (method === "PATCH" && pathname === "/api/settings") {
        const body = await readJsonBody<{
          provider?: string;
          model?: string;
          base_url?: string;
          api_key?: string;
          api_mode?: OpenAIApiMode;
          auto_suspend_seconds?: number;
        }>(req);
        if (typeof body.api_key === "string" && body.api_key.trim()) {
          storedOpenAiKey = body.api_key.trim();
        }
        if (typeof body.base_url === "string" && body.base_url.trim()) {
          runtimeSettings.base_url = body.base_url.trim().replace(/\/+$/, "");
        }
        if (typeof body.auto_suspend_seconds === "number" && body.auto_suspend_seconds >= 1) {
          runtimeSettings.auto_suspend_seconds = Math.round(body.auto_suspend_seconds);
        }
        const targetProvider = (body.provider ?? harness.llm.name).toLowerCase();
        if (targetProvider === "mock") {
          harness.setLLMProvider(new MockLLMProvider());
        } else if (targetProvider === "openai") {
          if (!storedOpenAiKey) {
            sendJson(res, 400, { error: "请先输入 API Key 再切换到 OpenAI 兼容模型" }, clientType);
            return;
          }
          harness.setLLMProvider(
            new OpenAICompatibleProvider({
              apiKey: storedOpenAiKey,
              baseUrl: runtimeSettings.base_url,
              model: body.model?.trim() || runtimeSettings.model || "gpt-6-luna",
              apiMode: body.api_mode,
            }),
          );
        }
        runtimeSettings.provider = harness.llm.name;
        runtimeSettings.model = harness.llm.model;
        runtimeSettings.api_mode = harness.llm.apiMode ?? harness.llm.name;
        const pub = getPublicSettings();
        events.publish(defaultUserId, "settings_updated", pub);
        sendJson(res, 200, pub, clientType);
        return;
      }

      // Spaces HTML/Markdown preview route: GET /spaces/:userId/:name
      const spaceMatch = /^\/spaces\/([^/]+)\/([^/]+)$/.exec(rawPathname);
      if (method === "GET" && spaceMatch) {
        const [, userId, rawName] = spaceMatch;
        const safeName = decodeURIComponent(rawName).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, "");
        const decodedUid = decodeURIComponent(userId);
        let content: string;
        try {
          content = await sandboxd.readFile(decodedUid, `/home/agent/spaces/${safeName}`);
        } catch {
          content = await sandboxd.readFile(decodedUid, `/home/agent/workspace/spaces/${safeName}`);
        }
        const isMarkdown = /\.(md|markdown)$/i.test(safeName);
        res.writeHead(200, {
          "Content-Type": isMarkdown ? "text/markdown; charset=utf-8" : "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'self' 'unsafe-inline' data:;",
          "Access-Control-Allow-Origin": "*",
        });
        res.end(content);
        return;
      }

      // Per-user routes: /api/v1/users/:userId/...
      const userMatch = /^\/api\/users\/([^/]+)\/(.+)$/.exec(pathname);
      if (userMatch) {
        const userId = decodeURIComponent(userMatch[1]);
        const sub = userMatch[2];
        const handled = await handleUserSubRoute(req, res, url, method, userId, sub, clientType);
        if (handled) return;
      }

      // Convenience unscoped multi-client routes (default user via ?user_id=... or "user_a")
      const unscopedUserSub =
        /^\/api\/(events|search|threads(?:\/.*)?|files(?:\/.*)?|spaces|browser(?:\/.*)?|connectors(?:\/.*)?|chat\/abort)$/.exec(
          pathname,
        );
      if (unscopedUserSub) {
        const handled = await handleUserSubRoute(req, res, url, method, defaultUserId, unscopedUserSub[1], clientType);
        if (handled) return;
      }

      // Sentinel Approvals proxy (returns { approvals, pending, history, allow_rules })
      if (method === "GET" && pathname === "/api/approvals") {
        if (!sentinel) {
          sendJson(res, 200, { approvals: [], pending: [], history: [], allow_rules: [] }, clientType);
          return;
        }
        const statusParam = url.searchParams.get("status") ?? undefined;
        const [{ approvals }, { rules }] = await Promise.all([
          sentinel.listApprovals(statusParam),
          sentinel.listAllowRules(),
        ]);
        const sorted = [...approvals].sort((a, b) => b.created_at.localeCompare(a.created_at));
        const pending = sorted.filter((a) => a.status === "PENDING");
        const history = sorted.filter((a) => a.status !== "PENDING");
        sendJson(res, 200, { approvals: sorted, pending, history, allow_rules: rules }, clientType);
        return;
      }

      const aprDecisionMatch = /^\/api\/approvals\/([^/]+)\/decision$/.exec(pathname);
      if (method === "POST" && aprDecisionMatch && sentinel) {
        const id = decodeURIComponent(aprDecisionMatch[1]);
        const body = await readJsonBody<{
          decision?: "allow_once" | "allow_always" | "deny";
          scope?: "destination_domain" | "connector";
        }>(req);
        const decision = body.decision ?? "allow_once";
        const result = await sentinel.decideApproval(id, decision, body.scope);
        try {
          const { approvals } = await sentinel.listApprovals();
          const target = approvals.find((a) => a.id === id);
          if (target) {
            events.publish(target.user_id || target.sandbox_id, "approval_update", {
              id: target.id,
              status: target.status,
              decision,
              scope: body.scope,
              method: target.method,
              url: target.url,
              host: target.host,
            });
          }
        } catch {}
        sendJson(res, 200, result, clientType);
        return;
      }

      const aprMatch = /^\/api\/approvals\/([^/]+)\/(approve|deny)$/.exec(pathname);
      if (method === "POST" && aprMatch && sentinel) {
        const [, id, action] = aprMatch;
        const result = action === "approve" ? await sentinel.approve(id) : await sentinel.deny(id);
        try {
          const { approvals } = await sentinel.listApprovals();
          const target = approvals.find((a) => a.id === id);
          if (target) {
            events.publish(target.user_id || target.sandbox_id, "approval_update", {
              id: target.id,
              status: target.status,
              method: target.method,
              url: target.url,
            });
          }
        } catch {}
        sendJson(res, 200, result, clientType);
        return;
      }

      // External 7x24 Scheduler routes (both /api/v1/schedules and /api/v1/cron aliases)
      if (method === "GET" && (pathname === "/api/schedules" || pathname === "/api/cron")) {
        const filterUser = url.searchParams.get("user_id");
        const all = scheduler.list();
        const filtered = filterUser ? all.filter((s) => s.user_id === filterUser) : all;
        sendJson(res, 200, { schedules: filtered, jobs: filtered }, clientType);
        return;
      }
      if (method === "POST" && (pathname === "/api/schedules" || pathname === "/api/cron")) {
        const body = await readJsonBody<{
          user_id?: string;
          name?: string;
          prompt?: string;
          delay_ms?: number;
          interval_ms?: number;
          idle_suspend_ms?: number;
        }>(req);
        const rec = scheduler.create({
          user_id: String(body.user_id ?? defaultUserId),
          name: String(body.name ?? "scheduled-job"),
          prompt: String(body.prompt ?? "Run scheduled background heartbeat"),
          delay_ms: body.delay_ms,
          interval_ms: body.interval_ms,
          idle_suspend_ms: body.idle_suspend_ms,
        });
        events.publish(rec.user_id, "schedule_run", { kind: "created", schedule_id: rec.id, schedule_name: rec.name });
        sendJson(res, 200, rec, clientType);
        return;
      }
      const trigMatch = /^\/api\/(?:schedules|cron)\/([^/]+)\/(?:trigger|run)$/.exec(pathname);
      if (method === "POST" && trigMatch) {
        sendJson(res, 200, await scheduler.triggerNow(decodeURIComponent(trigMatch[1])), clientType);
        return;
      }
      const schedIdMatch = /^\/api\/(?:schedules|cron)\/([^/]+)$/.exec(pathname);
      if (method === "PATCH" && schedIdMatch) {
        const id = decodeURIComponent(schedIdMatch[1]);
        const body = await readJsonBody<{
          name?: string;
          prompt?: string;
          delay_ms?: number;
          interval_ms?: number;
          idle_suspend_ms?: number;
          enabled?: boolean;
          paused?: boolean;
        }>(req);
        const updated = scheduler.update(id, body);
        if (!updated) {
          sendJson(res, 404, { error: `Schedule ${id} not found` }, clientType);
          return;
        }
        events.publish(updated.user_id, "schedule_run", {
          kind: "updated",
          schedule_id: updated.id,
          schedule_name: updated.name,
          enabled: updated.enabled,
        });
        sendJson(res, 200, updated, clientType);
        return;
      }
      if (method === "DELETE" && schedIdMatch) {
        const id = decodeURIComponent(schedIdMatch[1]);
        const existing = scheduler.get(id);
        const ok = scheduler.delete(id);
        if (ok && existing) {
          events.publish(existing.user_id, "schedule_run", { kind: "deleted", schedule_id: id });
        }
        sendJson(res, 200, { ok }, clientType);
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${rawPathname}` }, clientType);
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) }, clientType);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, host, () => resolve());
  });

  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : opts.port;

  return {
    baseUrl: `http://${host}:${boundPort}`,
    server,
    harness,
    scheduler,
    events,
    sandboxd,
    sentinel,
    cdpProxy,
    close: async () => {
      clearInterval(watcherTimer);
      scheduler.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
