import http from "node:http";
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
  sandboxd: SandboxdClient;
  sentinel?: SentinelClient;
  cdpProxy?: CDPProxyClient;
  close: () => Promise<void>;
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

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

export async function startControlPlaneServer(opts: ControlPlaneOptions): Promise<RunningControlPlane> {
  const host = opts.host ?? "127.0.0.1";
  const sandboxd = new SandboxdClient(opts.sandboxdUrl);
  const sentinel = opts.sentinelAdminUrl ? new SentinelClient(opts.sentinelAdminUrl) : undefined;
  const cdpProxy = opts.cdpProxyUrl ? new CDPProxyClient(opts.cdpProxyUrl) : undefined;
  const llm = opts.llm ?? createLLMProviderFromEnv();

  let harnessRef!: AgentHarness;
  const scheduler = new ExternalScheduler(
    sandboxd,
    async (userId, prompt) => {
      const turn = await harnessRef.runTurn(userId, prompt);
      return turn.reply;
    },
    opts.scheduleStorePath,
    opts.defaultIdleSuspendMs ?? 1500,
  );
  const harness = new AgentHarness(sandboxd, llm, cdpProxy, scheduler);
  harnessRef = harness;
  scheduler.start(200);

  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    try {
      if (method === "GET" && pathname === "/healthz") {
        sendJson(res, 200, { ok: true, service: "control-plane", llm_provider: llm.name, llm_model: llm.model });
        return;
      }

      if (method === "GET" && pathname === "/api/overview") {
        const [stats, list, approvals, browserState] = await Promise.all([
          sandboxd.stats().catch(() => null),
          sandboxd.listSandboxes().catch(() => ({ sandboxes: [] })),
          sentinel ? sentinel.listApprovals().catch(() => ({ approvals: [] })) : Promise.resolve({ approvals: [] }),
          cdpProxy ? cdpProxy.getState().catch(() => null) : Promise.resolve(null),
        ]);
        sendJson(res, 200, {
          llm: { provider: llm.name, model: llm.model },
          pool_stats: stats,
          sandboxes: list.sandboxes,
          approvals: approvals.approvals,
          schedules: scheduler.list(),
          browser_state: browserState,
          cdp_proxy_url: opts.cdpProxyUrl ?? null,
          vnc_ws_url: cdpProxy ? cdpProxy.vncWsUrl() : null,
        });
        return;
      }

      // Spaces HTML preview route: GET /spaces/:userId/:name
      const spaceMatch = /^\/spaces\/([^/]+)\/([^/]+)$/.exec(pathname);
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

      // Per-user routes: /api/users/:userId/...
      const userMatch = /^\/api\/users\/([^/]+)\/(.+)$/.exec(pathname);
      if (userMatch) {
        const userId = decodeURIComponent(userMatch[1]);
        const sub = userMatch[2];

        if (method === "POST" && sub === "chat") {
          const body = await readJsonBody<{ prompt?: string }>(req);
          const turn = await harness.runTurn(userId, String(body.prompt ?? ""));
          sendJson(res, 200, turn);
          return;
        }
        if (method === "GET" && sub === "messages") {
          sendJson(res, 200, { messages: harness.getHistory(userId) });
          return;
        }
        if (method === "POST" && sub === "vm/start") {
          const body = await readJsonBody<{ memory_mib?: number; vcpus?: number }>(req);
          const info = await sandboxd.createSandbox({
            sandbox_id: userId,
            user_id: userId,
            memory_mib: body.memory_mib ?? 1024,
            vcpus: body.vcpus ?? 2,
          });
          sendJson(res, 200, info);
          return;
        }
        if (method === "POST" && sub === "vm/suspend") {
          sendJson(res, 200, await sandboxd.suspendSandbox(userId));
          return;
        }
        if (method === "POST" && sub === "vm/resume") {
          sendJson(res, 200, await sandboxd.resumeSandbox(userId));
          return;
        }
        if (method === "POST" && sub === "exec") {
          const body = await readJsonBody<{ cmd?: string; cwd?: string }>(req);
          const out = await sandboxd.exec(userId, { shell: true, cmd: String(body.cmd ?? ""), cwd: body.cwd });
          sendJson(res, 200, out);
          return;
        }
        if (method === "GET" && sub === "files") {
          const dir = url.searchParams.get("path") || "/home/agent";
          sendJson(res, 200, await sandboxd.listDir(userId, dir));
          return;
        }
        if (method === "GET" && sub === "files/read") {
          const fp = url.searchParams.get("path") || "";
          const content = await sandboxd.readFile(userId, fp);
          sendJson(res, 200, { path: fp, content });
          return;
        }
        if (method === "POST" && sub === "files/write") {
          const body = await readJsonBody<{ path?: string; content?: string }>(req);
          sendJson(res, 200, await sandboxd.writeFile(userId, String(body.path ?? ""), String(body.content ?? "")));
          return;
        }
        if (method === "POST" && sub === "browser/start") {
          const ep = await harness.ensureBrowserStarted(userId, false);
          sendJson(res, 200, { ...ep, vnc_ws_url: cdpProxy?.vncWsUrl() ?? null });
          return;
        }
        if (method === "POST" && sub === "browser/restart") {
          const ep = await harness.ensureBrowserStarted(userId, true);
          sendJson(res, 200, { ...ep, vnc_ws_url: cdpProxy?.vncWsUrl() ?? null });
          return;
        }
        if (method === "POST" && sub === "browser/takeover") {
          const body = await readJsonBody<{ reason?: string }>(req);
          sendJson(res, 200, await harness.requestTakeover(userId, body.reason ?? "Manual user takeover"));
          return;
        }
        if (method === "POST" && sub === "browser/handback") {
          sendJson(res, 200, await harness.handbackToAgent(userId));
          return;
        }
        if (method === "GET" && sub === "browser/state") {
          const st = cdpProxy ? await cdpProxy.getState() : null;
          sendJson(res, 200, {
            endpoint: harness.getBrowserEndpoint(userId) ?? null,
            cdp_state: st,
            vnc_ws_url: cdpProxy?.vncWsUrl() ?? null,
          });
          return;
        }
      }

      // Sentinel Approvals proxy
      if (method === "GET" && pathname === "/api/approvals") {
        if (!sentinel) {
          sendJson(res, 200, { approvals: [] });
          return;
        }
        sendJson(res, 200, await sentinel.listApprovals(url.searchParams.get("status") ?? undefined));
        return;
      }
      const aprMatch = /^\/api\/approvals\/([^/]+)\/(approve|deny)$/.exec(pathname);
      if (method === "POST" && aprMatch && sentinel) {
        const [, id, action] = aprMatch;
        sendJson(res, 200, action === "approve" ? await sentinel.approve(id) : await sentinel.deny(id));
        return;
      }

      // External 7x24 Scheduler routes
      if (method === "GET" && pathname === "/api/schedules") {
        sendJson(res, 200, { schedules: scheduler.list() });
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
        sendJson(res, 200, rec);
        return;
      }
      const trigMatch = /^\/api\/schedules\/([^/]+)\/trigger$/.exec(pathname);
      if (method === "POST" && trigMatch) {
        sendJson(res, 200, await scheduler.triggerNow(trigMatch[1]));
        return;
      }
      const delSchedMatch = /^\/api\/schedules\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && delSchedMatch) {
        sendJson(res, 200, { ok: scheduler.delete(delSchedMatch[1]) });
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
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
    sandboxd,
    sentinel,
    cdpProxy,
    close: async () => {
      scheduler.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
