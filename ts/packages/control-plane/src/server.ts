import http from "node:http";
import path from "node:path";
import { UserEventBus, type UserEventEnvelope } from "./events.ts";
import { AgentHarness } from "./harness.ts";
import { CDPProxyClient, SandboxdClient, SentinelClient } from "./index.ts";
import { createLLMProviderFromEnv, type LLMProvider } from "./llm.ts";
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
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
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
  const llm = opts.llm ?? createLLMProviderFromEnv();
  const events = new UserEventBus(200);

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
  const harness = new AgentHarness(sandboxd, llm, cdpProxy, scheduler);
  harnessRef = harness;
  scheduler.start(200);

  // Lightweight state-change watcher for connected SSE subscribers (detects out-of-band Sentinel approvals / VM transitions)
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

    try {
      if (method === "GET" && pathname === "/healthz") {
        sendJson(
          res,
          200,
          { ok: true, service: "control-plane", api_version: "v1", llm_provider: llm.name, llm_model: llm.model },
          clientType,
        );
        return;
      }

      if (method === "GET" && pathname === "/api/overview") {
        const [stats, list, approvals, browserState] = await Promise.all([
          sandboxd.stats().catch(() => null),
          sandboxd.listSandboxes().catch(() => ({ sandboxes: [] })),
          sentinel ? sentinel.listApprovals().catch(() => ({ approvals: [] })) : Promise.resolve({ approvals: [] }),
          cdpProxy ? cdpProxy.getState().catch(() => null) : Promise.resolve(null),
        ]);
        sendJson(
          res,
          200,
          {
            api_version: "v1",
            client_type: clientType,
            llm: { provider: llm.name, model: llm.model, api_mode: llm.apiMode ?? llm.name },
            pool_stats: stats,
            sandboxes: list.sandboxes,
            approvals: approvals.approvals,
            schedules: scheduler.list(),
            browser_state: browserState,
            cdp_proxy_url: opts.cdpProxyUrl ?? null,
            vnc_ws_url: cdpProxy ? cdpProxy.vncWsUrl() : null,
          },
          clientType,
        );
        return;
      }

      // Spaces HTML preview route: GET /spaces/:userId/:name (user's own sandboxed HTML artifact)
      const spaceMatch = /^\/spaces\/([^/]+)\/([^/]+)$/.exec(rawPathname);
      if (method === "GET" && spaceMatch) {
        const [, userId, rawName] = spaceMatch;
        const safeName = decodeURIComponent(rawName).replace(/[^a-zA-Z0-9._-]/g, "");
        const html = await sandboxd.readFile(decodeURIComponent(userId), `/home/agent/spaces/${safeName}`);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'self' 'unsafe-inline' data:;",
          "Access-Control-Allow-Origin": "*",
        });
        res.end(html);
        return;
      }

      // Per-user routes: /api/v1/users/:userId/... (and /api/users/:userId/...)
      const userMatch = /^\/api\/users\/([^/]+)\/(.+)$/.exec(pathname);
      if (userMatch) {
        const userId = decodeURIComponent(userMatch[1]);
        const sub = userMatch[2];

        // Per-user resumable SSE event stream (supports Last-Event-ID for Web/Desktop/Mobile reconnect)
        if (method === "GET" && sub === "events") {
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

          // Replay missed events strictly > lastEventId before streaming live events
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
          return;
        }

        // Multi-Thread / Side Chats
        if (method === "GET" && sub === "threads") {
          sendJson(res, 200, { threads: harness.listThreads(userId) }, clientType);
          return;
        }
        if (method === "POST" && sub === "threads") {
          const body = await readJsonBody<{ title?: string }>(req);
          const created = harness.createThread(userId, body.title);
          events.publish(userId, "thread_updated", { thread_id: created.id, action: "created", title: created.title });
          sendJson(res, 200, created, clientType);
          return;
        }

        const threadDeleteMatch = /^threads\/([^/]+)$/.exec(sub);
        if (method === "DELETE" && threadDeleteMatch) {
          const threadId = decodeURIComponent(threadDeleteMatch[1]);
          const ok = harness.deleteThread(userId, threadId);
          if (ok) {
            events.publish(userId, "thread_updated", { thread_id: threadId, action: "deleted" });
          }
          sendJson(res, 200, { ok }, clientType);
          return;
        }

        const threadMessagesMatch = /^threads\/([^/]+)\/messages$/.exec(sub);
        if (method === "GET" && threadMessagesMatch) {
          const threadId = decodeURIComponent(threadMessagesMatch[1]);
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
          return;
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
              });
            }
          } catch (err) {
            writeSSE(res, "error", { error: err instanceof Error ? err.message : String(err) });
          } finally {
            if (!res.writableEnded) {
              res.end();
            }
          }
          return;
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
          return;
        }

        // Legacy main-thread chat & messages (100% backward compatible)
        if (method === "POST" && sub === "chat") {
          const body = await readJsonBody<{ prompt?: string; attachments?: string[] }>(req);
          const turn = await harness.runTurnInThread(userId, "main", String(body.prompt ?? ""), {
            attachments: Array.isArray(body.attachments) ? body.attachments.map(String) : [],
          });
          events.publish(userId, "thread_updated", { thread_id: "main", turn_id: turn.turn_id });
          sendJson(res, 200, turn, clientType);
          return;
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
          return;
        }

        // Connectors / Surrogate Token policy metadata (zero secrets!)
        if (method === "GET" && sub === "connectors") {
          const bindings = sentinel ? (await sentinel.listBindings(userId)).bindings : [];
          sendJson(res, 200, { user_id: userId, connectors: bindings }, clientType);
          return;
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
          sendJson(res, 200, { path: targetPath, name: safeName, size: written.written }, clientType);
          return;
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
          return;
        }
        if (method === "POST" && sub === "vm/suspend") {
          const info = await sandboxd.suspendSandbox(userId);
          events.publish(userId, "vm_state", { state: info.state, host_rss_bytes: info.host_rss_bytes });
          sendJson(res, 200, info, clientType);
          return;
        }
        if (method === "POST" && sub === "vm/resume") {
          const info = await sandboxd.resumeSandbox(userId);
          events.publish(userId, "vm_state", { state: info.state, resume_duration_ms: info.resume_duration_ms, host_rss_bytes: info.host_rss_bytes });
          sendJson(res, 200, info, clientType);
          return;
        }
        if (method === "POST" && sub === "exec") {
          const body = await readJsonBody<{ cmd?: string; cwd?: string }>(req);
          const out = await sandboxd.exec(userId, { shell: true, cmd: String(body.cmd ?? ""), cwd: body.cwd });
          sendJson(res, 200, out, clientType);
          return;
        }
        if (method === "GET" && sub === "files") {
          const dir = url.searchParams.get("path") || "/home/agent";
          sendJson(res, 200, await sandboxd.listDir(userId, dir), clientType);
          return;
        }
        if (method === "GET" && sub === "files/read") {
          const fp = url.searchParams.get("path") || "";
          const content = await sandboxd.readFile(userId, fp);
          sendJson(res, 200, { path: fp, content }, clientType);
          return;
        }
        if (method === "POST" && sub === "files/write") {
          const body = await readJsonBody<{ path?: string; content?: string }>(req);
          sendJson(res, 200, await sandboxd.writeFile(userId, String(body.path ?? ""), String(body.content ?? "")), clientType);
          return;
        }
        if (method === "POST" && sub === "browser/start") {
          const ep = await harness.ensureBrowserStarted(userId, false);
          events.publish(userId, "browser_state", { mode: "AGENT_ACTIVE", browser_ready: ep.ok });
          sendJson(res, 200, { ...ep, vnc_ws_url: cdpProxy?.vncWsUrl() ?? null }, clientType);
          return;
        }
        if (method === "POST" && sub === "browser/restart") {
          const ep = await harness.ensureBrowserStarted(userId, true);
          events.publish(userId, "browser_state", { mode: "AGENT_ACTIVE", browser_ready: ep.ok, restarted: true });
          sendJson(res, 200, { ...ep, vnc_ws_url: cdpProxy?.vncWsUrl() ?? null }, clientType);
          return;
        }
        if (method === "POST" && sub === "browser/takeover") {
          const body = await readJsonBody<{ reason?: string; thread_id?: string }>(req);
          const result = await harness.requestTakeover(userId, body.reason ?? "Manual user takeover", body.thread_id);
          events.publish(userId, "browser_state", { mode: result.mode, reason: result.reason });
          sendJson(res, 200, result, clientType);
          return;
        }
        if (method === "POST" && sub === "browser/handback") {
          const body = await readJsonBody<{ thread_id?: string }>(req);
          const result = await harness.handbackToAgent(userId, body.thread_id);
          events.publish(userId, "browser_state", {
            mode: result.mode,
            active_tab_url: result.active_tab_url,
            active_tab_title: result.active_tab_title,
          });
          sendJson(res, 200, result, clientType);
          return;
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
            },
            clientType,
          );
          return;
        }
      }

      // Sentinel Approvals proxy
      if (method === "GET" && pathname === "/api/approvals") {
        if (!sentinel) {
          sendJson(res, 200, { approvals: [] }, clientType);
          return;
        }
        sendJson(res, 200, await sentinel.listApprovals(url.searchParams.get("status") ?? undefined), clientType);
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

      // External 7x24 Scheduler routes
      if (method === "GET" && pathname === "/api/schedules") {
        const filterUser = url.searchParams.get("user_id");
        const all = scheduler.list();
        sendJson(
          res,
          200,
          { schedules: filterUser ? all.filter((s) => s.user_id === filterUser) : all },
          clientType,
        );
        return;
      }
      if (method === "POST" && pathname === "/api/schedules") {
        const body = await readJsonBody<{
          user_id?: string;
          name?: string;
          prompt?: string;
          delay_ms?: number;
          interval_ms?: number;
          idle_suspend_ms?: number;
        }>(req);
        const rec = scheduler.create({
          user_id: String(body.user_id ?? "user_a"),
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
      const trigMatch = /^\/api\/schedules\/([^/]+)\/trigger$/.exec(pathname);
      if (method === "POST" && trigMatch) {
        sendJson(res, 200, await scheduler.triggerNow(trigMatch[1]), clientType);
        return;
      }
      const delSchedMatch = /^\/api\/schedules\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && delSchedMatch) {
        sendJson(res, 200, { ok: scheduler.delete(delSchedMatch[1]) }, clientType);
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
