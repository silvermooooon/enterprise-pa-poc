import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { CDPClient, discoverPageTarget } from "../packages/control-plane/src/cdp-client.ts";
import {
  CDPProxyClient,
  SandboxdClient,
  SentinelClient,
  startDaemonProcess,
  waitForHttpHealth,
} from "../packages/control-plane/src/index.ts";
import { MockLLMProvider } from "../packages/control-plane/src/llm.ts";
import { RFBClient } from "../packages/control-plane/src/rfb-client.ts";
import { startControlPlaneServer } from "../packages/control-plane/src/server.ts";
import {
  CDP_PROXY_BIN,
  CERTS_DIR,
  DATA_DIR,
  GOLDEN_DIR,
  REPO_ROOT,
  SANDBOXD_BIN,
  SENTINEL_BIN,
  VerifyRunner,
  getFreePort,
  sleep,
} from "./common.ts";

const CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SESSION_COOKIE_SECRET = "SESSION_SECRET_COOKIE_UX03";
const DASHBOARD_SECRET = "DASHBOARD_SECRET_VALUE_OK";
const REAL_CORP_SECRET = "REAL_CORP_SECRET_UX04";
const CORP_SURROGATE = "surr_v1_corp_ux04";
const SHOTS_DIR = path.join(DATA_DIR, "ux-verify-shots");
const ORCA_SCRATCH_DIR =
  "/Users/silver/Library/Application Support/orca/chat-scratch/4182c08f9d80a9efff1df87b7b8790b8";

async function startTargetLoginApp(port: number): Promise<http.Server> {
  const srv = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    const cookie = req.headers["cookie"] ?? "";

    if (req.method === "GET" && url === "/login") {
      const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Enterprise SSO Login + MFA</title>
  <style>
    html, body { margin: 0; padding: 0; background: #1e293b; color: #f8fafc; font-family: sans-serif; }
    .box { position: fixed; top: 80px; left: 60px; width: 520px; background: #0f172a; padding: 24px; border: 4px solid #38bdf8; }
    h1 { margin: 0 0 16px; color: #38bdf8; font-size: 26px; }
    input { display: block; width: 440px; height: 42px; margin: 10px 0; font-size: 20px; padding: 4px 10px; background: #ffffff; color: #000000; border: 2px solid #94a3b8; }
    button { width: 220px; height: 46px; font-size: 20px; background: #10b981; color: #ffffff; border: none; margin-top: 10px; }
  </style>
</head>
<body>
  <div class="box">
    <h1>Enterprise Sign In (MFA Required)</h1>
    <form method="POST" action="/login">
      <input id="username" name="username" placeholder="Username" tabindex="1" autofocus />
      <input id="password" name="password" type="password" placeholder="Password" tabindex="2" />
      <input id="mfa" name="mfa" placeholder="MFA 6-digit code" tabindex="3" />
      <button id="submit" type="submit" tabindex="4">Verify & Sign In</button>
    </form>
  </div>
</body>
</html>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (req.method === "POST" && url === "/login") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      if (params.get("username") === "alice" && params.get("password") === "hunter2" && params.get("mfa") === "654321") {
        res.writeHead(302, {
          Location: "/dashboard",
          "Set-Cookie": `pa_session=${SESSION_COOKIE_SECRET}; HttpOnly; Max-Age=3600; Path=/`,
        });
        res.end("login ok");
        return;
      }
      res.writeHead(401, { "Content-Type": "text/html" });
      res.end("<html><body>INVALID_CREDS</body></html>");
      return;
    }

    if (req.method === "GET" && url === "/dashboard") {
      if (!cookie.includes(`pa_session=${SESSION_COOKIE_SECRET}`)) {
        res.writeHead(302, { Location: "/login" });
        res.end("redirect to login");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><meta charset="utf-8" /><title>Authenticated Dashboard</title></head>
<body style="background:#064e3b;color:#ecfdf5;font-family:sans-serif;padding:48px">
  <h1 style="font-size:32px">Authenticated Enterprise Dashboard</h1>
  <p style="font-size:24px" id="secret-val">${DASHBOARD_SECRET}</p>
</body>
</html>`);
      return;
    }

    res.writeHead(302, { Location: "/dashboard" });
    res.end();
  });
  await new Promise<void>((r) => srv.listen(port, "127.0.0.1", r));
  return srv;
}

async function startMockCorpApi(port: number): Promise<http.Server> {
  const srv = http.createServer((req, res) => {
    const auth = req.headers["authorization"] ?? "";
    if (req.method === "POST" && req.url === "/v1/reports") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          endpoint: "/v1/reports",
          real_secret_present: auth === `Bearer ${REAL_CORP_SECRET}`,
        }),
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, method: req.method, url: req.url }));
  });
  await new Promise<void>((r) => srv.listen(port, "127.0.0.1", r));
  return srv;
}

async function startViteDevServer(port: number, controlPlaneUrl: string, logPath: string): Promise<{ proc: ChildProcess; stop: () => Promise<void> }> {
  const webUiDir = path.join(REPO_ROOT, "ts/packages/web-ui");
  const fd = fs.openSync(logPath, "a");
  const proc = spawn("npx", ["vite", "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
    cwd: webUiDir,
    env: { ...process.env, CONTROL_PLANE_URL: controlPlaneUrl },
    stdio: ["ignore", fd, fd],
  });
  const exitP = new Promise<void>((resolve) => {
    proc.once("exit", () => {
      try {
        fs.closeSync(fd);
      } catch {}
      resolve();
    });
  });
  await waitForHttpHealth(`http://127.0.0.1:${port}/`, 15_000);
  return {
    proc,
    stop: async () => {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await Promise.race([exitP, sleep(3000)]);
        if (proc.exitCode === null) {
          proc.kill("SIGKILL");
          await exitP;
        }
      }
    },
  };
}

class RealChromeDriver {
  private proc: ChildProcess | null = null;
  private cdp: CDPClient | null = null;
  public readonly savedShots: string[] = [];

  async start(profileDir: string): Promise<void> {
    if (!fs.existsSync(CHROME_BIN)) {
      throw new Error(`Google Chrome not found at ${CHROME_BIN}`);
    }
    const debugPort = await getFreePort();
    fs.mkdirSync(profileDir, { recursive: true });
    this.proc = spawn(
      CHROME_BIN,
      [
        "--headless=new",
        `--remote-debugging-port=${debugPort}`,
        "--window-size=1440,900",
        "--force-device-scale-factor=2",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        `--user-data-dir=${profileDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "ignore"] },
    );

    await waitForHttpHealth(`http://127.0.0.1:${debugPort}/json/version`, 15_000);
    const target = await discoverPageTarget(`http://127.0.0.1:${debugPort}`);
    this.cdp = new CDPClient(target.webSocketDebuggerUrl!);
    await this.cdp.connect();
    await this.cdp.send("Page.enable");
    await this.cdp.send("DOM.enable");
    await this.cdp.send("Runtime.enable");
    await this.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });
  }

  async goto(url: string): Promise<void> {
    await this.cdp!.navigate(url);
    await sleep(400);
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.cdp!.send<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
      },
    );
    if (res.exceptionDetails) {
      throw new Error(`Browser eval error: ${res.exceptionDetails.text ?? JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value as T;
  }

  async waitFor<T = unknown>(expression: string, timeoutMs = 20_000, label = expression): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let lastVal: unknown;
    while (Date.now() < deadline) {
      try {
        const val = await this.eval<T>(expression);
        lastVal = val;
        if (val) return val;
      } catch {}
      await sleep(150);
    }
    throw new Error(`Timed out waiting for [${label}] (last=${JSON.stringify(lastVal)})`);
  }

  async click(selector: string): Promise<void> {
    const ok = await this.eval<boolean>(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`,
    );
    if (!ok) throw new Error(`Element not found for click: ${selector}`);
  }

  async fill(selector: string, value: string): Promise<void> {
    const ok = await this.eval<boolean>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, ${JSON.stringify(value)});
        else el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`,
    );
    if (!ok) throw new Error(`Element not found for fill: ${selector}`);
  }

  async setFileInput(selector: string, filePath: string): Promise<void> {
    const doc = await this.cdp!.send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: -1 });
    const q = await this.cdp!.send<{ nodeId: number }>("DOM.querySelector", {
      nodeId: doc.root.nodeId,
      selector,
    });
    if (!q.nodeId) throw new Error(`File input not found: ${selector}`);
    await this.cdp!.send("DOM.setFileInputFiles", {
      nodeId: q.nodeId,
      files: [filePath],
    });
  }

  async screenshot(filename: string): Promise<string> {
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    const b64 = await this.cdp!.screenshotBase64();
    const buf = Buffer.from(b64, "base64");
    const outPath = path.join(SHOTS_DIR, filename);
    fs.writeFileSync(outPath, buf);
    try {
      fs.mkdirSync(ORCA_SCRATCH_DIR, { recursive: true });
      fs.writeFileSync(path.join(ORCA_SCRATCH_DIR, filename), buf);
    } catch {}
    this.savedShots.push(outPath);
    return outPath;
  }

  async close(): Promise<void> {
    if (this.cdp) {
      await this.cdp.close().catch(() => {});
      this.cdp = null;
    }
    if (this.proc && this.proc.exitCode === null) {
      const p = this.proc;
      const exitP = new Promise<void>((r) => p.once("exit", () => r()));
      p.kill("SIGTERM");
      await Promise.race([exitP, sleep(3000)]);
      if (p.exitCode === null) {
        p.kill("SIGKILL");
        await exitP;
      }
      this.proc = null;
    }
  }
}

async function readFirstSSEEvents(
  url: string,
  headers: Record<string, string>,
  minEvents: number,
  timeoutMs = 5000,
): Promise<Array<{ id?: string; event: string; data: unknown }>> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const events: Array<{ id?: string; event: string; data: unknown }> = [];
  try {
    const res = await fetch(url, { headers, signal: ac.signal });
    if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (events.length < minEvents) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const blocks = buf.split(/\r?\n\r?\n/);
      buf = blocks.pop() ?? "";
      for (const b of blocks) {
        if (!b.trim() || b.trim().startsWith(":")) continue;
        let id: string | undefined;
        let event = "message";
        const dataLines: string[] = [];
        for (const line of b.split(/\r?\n/)) {
          if (line.startsWith("id:")) id = line.slice(3).trim();
          else if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length > 0) {
          events.push({ id, event, data: JSON.parse(dataLines.join("\n")) });
        }
      }
    }
  } catch (err) {
    if (!(err instanceof DOMException && err.name === "AbortError")) {
      throw err;
    }
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
  return events;
}

async function main() {
  const runner = new VerifyRunner("verify_ux_cases");
  const targetPort = await getFreePort();
  const corpApiPort = await getFreePort();
  const sentinelAdminPort = await getFreePort();
  const sandboxdPort = await getFreePort();
  const cdpProxyPort = await getFreePort();
  const cpPort = await getFreePort();
  const vitePort = await getFreePort();

  const workDir = path.join(DATA_DIR, `verify-ux-${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });
  const sentinelUds = `/tmp/pa-ux-sentinel-${Date.now()}.sock`;
  const tunnelSecret = "ux-verify-tunnel-secret";

  const targetSrv = await startTargetLoginApp(targetPort);
  const corpApiSrv = await startMockCorpApi(corpApiPort);

  const sentinelDaemon = await startDaemonProcess(
    SENTINEL_BIN,
    [
      "--uds",
      sentinelUds,
      "--admin-listen",
      `127.0.0.1:${sentinelAdminPort}`,
      "--ca-cert",
      path.join(CERTS_DIR, "sentinel-ca.pem"),
      "--ca-key",
      path.join(CERTS_DIR, "sentinel-ca.key"),
      "--vault-path",
      path.join(workDir, "vault.enc.json"),
      "--tunnel-secret",
      tunnelSecret,
      "--host-override",
      `target.local=127.0.0.1:${targetPort},api.corp.local=127.0.0.1:${corpApiPort}`,
      "--allow-upstream-addrs",
      `127.0.0.1:${targetPort},127.0.0.1:${corpApiPort}`,
      "--approval-timeout",
      "30s",
    ],
    `http://127.0.0.1:${sentinelAdminPort}/healthz`,
    path.join(workDir, "sentinel.log"),
  );

  const sandboxDaemon = await startDaemonProcess(
    SANDBOXD_BIN,
    [
      "--listen",
      `127.0.0.1:${sandboxdPort}`,
      "--golden-dir",
      GOLDEN_DIR,
      "--work-dir",
      workDir,
      "--sentinel-sock",
      sentinelUds,
      "--sentinel-secret",
      tunnelSecret,
      "--max-active-vms",
      "4",
      "--max-active-ram-mib",
      "4096",
    ],
    `http://127.0.0.1:${sandboxdPort}/healthz`,
    path.join(workDir, "sandboxd.log"),
  );

  const cdpProxyDaemon = await startDaemonProcess(
    CDP_PROXY_BIN,
    ["--listen", `127.0.0.1:${cdpProxyPort}`],
    `http://127.0.0.1:${cdpProxyPort}/healthz`,
    path.join(workDir, "cdp-proxy.log"),
  );

  const cp = await startControlPlaneServer({
    port: cpPort,
    sandboxdUrl: `http://127.0.0.1:${sandboxdPort}`,
    sentinelAdminUrl: `http://127.0.0.1:${sentinelAdminPort}`,
    cdpProxyUrl: `http://127.0.0.1:${cdpProxyPort}`,
    scheduleStorePath: path.join(workDir, "schedules.json"),
    defaultIdleSuspendMs: 1500,
    llm: new MockLLMProvider(),
  });

  const vite = await startViteDevServer(vitePort, cp.baseUrl, path.join(workDir, "vite.log"));
  const chrome = new RealChromeDriver();
  const sbx = new SandboxdClient(`http://127.0.0.1:${sandboxdPort}`);
  const sentinel = new SentinelClient(`http://127.0.0.1:${sentinelAdminPort}`);
  const cdpProxy = new CDPProxyClient(`http://127.0.0.1:${cdpProxyPort}`);
  let rfb: RFBClient | null = null;

  try {
    // Issue zero-plaintext Surrogate Token for user_a (for Case 4 & Connectors drawer)
    await sentinel.issueSecret({
      user_id: "user_a",
      sandbox_id: "user_a",
      real_secret: REAL_CORP_SECRET,
      custom_surrogate: CORP_SURROGATE,
      allowed_hosts: ["api.corp.local"],
      allowed_methods: ["GET"],
      require_approval_methods: ["POST"],
      block_when_tainted: true,
    });

    // Provision user_a real ARM64 Linux microVM (1536 MiB so real Chromium 136 runs smoothly)
    await sbx.createSandbox({ sandbox_id: "user_a", user_id: "user_a", vcpus: 2, memory_mib: 1536 });

    // =========================================================================
    // MULTI-CLIENT /api/v1 CONTRACT CHECK (Desktop + Mobile + Resumable SSE)
    // =========================================================================
    const desktopOvRes = await fetch(`${cp.baseUrl}/api/v1/overview`, {
      headers: { "X-Client-Type": "desktop", Authorization: "Bearer demo-desktop-token" },
    });
    const desktopOv = (await desktopOvRes.json()) as { api_version?: string; client_type?: string };
    const mobileOvRes = await fetch(`${cp.baseUrl}/api/v1/overview`, {
      headers: { "X-Client-Type": "mobile", Authorization: "Bearer demo-mobile-token" },
    });
    const mobileOv = (await mobileOvRes.json()) as { api_version?: string; client_type?: string };

    // Publish two events and verify mobile reconnect with Last-Event-ID replays missed events
    const ev1 = cp.events.publish("user_a", "vm_state", { state: "RUNNING", source: "api_v1_check_1" });
    const ev2 = cp.events.publish("user_a", "vm_state", { state: "RUNNING", source: "api_v1_check_2" });
    const replayed = await readFirstSSEEvents(
      `${cp.baseUrl}/api/v1/users/user_a/events`,
      { "X-Client-Type": "mobile", "Last-Event-ID": String(ev1.id) },
      2,
    );
    runner.assert(
      "multi_client_api_v1_and_resumable_sse_last_event_id",
      desktopOvRes.headers.get("x-api-version") === "v1" &&
        desktopOv.client_type === "desktop" &&
        mobileOv.client_type === "mobile" &&
        replayed.some((e) => e.id === String(ev2.id) && e.event === "vm_state") &&
        replayed.some((e) => e.event === "connected"),
      {
        desktop_client_type: desktopOv.client_type,
        mobile_client_type: mobileOv.client_type,
        replayed_ids: replayed.map((e) => ({ id: e.id, event: e.event })),
      },
    );

    // Launch real local Google Chrome at 1440x900 @ 2x DPR
    await chrome.start(path.join(workDir, "chrome-profile"));
    await chrome.goto(`http://127.0.0.1:${vitePort}/`);
    await chrome.waitFor(`!!document.querySelector('[data-testid="muse-app"]')`, 15_000, "muse-app mount");

    // =========================================================================
    // CASE 1: Chat + File Upload + SSE Progress + Artifacts + HTML Space Preview
    // =========================================================================
    const initialTheme = await chrome.eval<string>(
      `document.querySelector('[data-testid="muse-app"]')?.getAttribute('data-theme')`,
    );
    const sampleSales = [
      { region: "APAC", revenue: 420000 },
      { region: "EMEA", revenue: 310000 },
      { region: "NA", revenue: 580000 },
    ];
    const salesFilePath = path.join(workDir, "sales.json");
    fs.writeFileSync(salesFilePath, JSON.stringify(sampleSales, null, 2));

    await chrome.setFileInput('[data-testid="file-upload-input"]', salesFilePath);
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="attachment-chip-sales.json"]')`,
      10_000,
      "sales.json attachment chip",
    );

    await chrome.fill(
      '[data-testid="chat-input"]',
      "Analyze /home/agent/workspace/sales.json by writing and running a Node.js script, write a Markdown report to /home/agent/workspace/report.md with total revenue and top region, and create an HTML Space preview named sales-dashboard.",
    );
    await chrome.click('[data-testid="chat-send-btn"]');

    await chrome.waitFor(
      `document.querySelectorAll('[data-testid="chat-turn"]').length >= 1 && !document.querySelector('[data-testid="streaming-turn"]')`,
      25_000,
      "case 1 turn completion",
    );

    const case1Dom = await chrome.eval<{
      proseText: string;
      hasTable: boolean;
      timelineText: string;
      hasReportCard: boolean;
      hasSpaceCard: boolean;
    }>(`(() => {
      const prose = document.querySelector('[data-testid="assistant-prose"]');
      const tl = document.querySelector('[data-testid="step-timeline-toggle"]');
      return {
        proseText: prose?.textContent || '',
        hasTable: !!prose?.querySelector('table'),
        timelineText: tl?.textContent || '',
        hasReportCard: !!document.querySelector('[data-testid="artifact-card-report.md"]'),
        hasSpaceCard: !!document.querySelector('[data-testid="space-card-sales-dashboard.html"]'),
      };
    })()`);

    // Click inline Space Card and verify Right Workbench Drawer renders Quarterly Sales Space inside iframe
    await chrome.click('[data-testid="space-card-sales-dashboard.html"]');
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="space-preview-iframe"]')`,
      10_000,
      "space preview iframe",
    );
    await sleep(600);
    const spaceHtmlRes = await fetch(`${cp.baseUrl}/spaces/user_a/sales-dashboard.html`);
    const spaceHtmlText = await spaceHtmlRes.text();
    const iframeSrc = await chrome.eval<string>(
      `document.querySelector('[data-testid="space-preview-iframe"]')?.getAttribute('src') || ''`,
    );
    const shot1 = await chrome.screenshot("ux-case-01-chat-space.png");

    runner.assert(
      "case_01_chat_upload_artifacts_space",
      initialTheme === "light" &&
        case1Dom.hasTable &&
        /1,310,000/.test(case1Dom.proseText) &&
        case1Dom.timelineText.includes("已完成 5 步操作") &&
        case1Dom.hasReportCard &&
        case1Dom.hasSpaceCard &&
        iframeSrc.includes("/spaces/user_a/sales-dashboard.html") &&
        spaceHtmlText.includes("Quarterly Sales Space"),
      { initialTheme, ...case1Dom, iframeSrc, screenshot: shot1 },
    );

    // =========================================================================
    // CASE 2: Side Chats (Isolated Context) + Shared Persistent Cloud VM
    // =========================================================================
    await chrome.click('[data-testid="drawer-close-btn"]');
    await chrome.click('[data-testid="new-side-chat-btn"]');
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="chat-empty-state"]') && document.querySelectorAll('[data-testid="chat-turn"]').length === 0`,
      10_000,
      "empty side chat",
    );

    await chrome.fill(
      '[data-testid="chat-input"]',
      "请读取 /home/agent/workspace/report.md 并总结关键数据（总营收与领先大区）",
    );
    await chrome.click('[data-testid="chat-send-btn"]');
    await chrome.waitFor(
      `document.querySelectorAll('[data-testid="chat-turn"]').length === 1 && !document.querySelector('[data-testid="streaming-turn"]')`,
      20_000,
      "side chat reply",
    );

    const sideChatReply = await chrome.eval<string>(
      `document.querySelector('[data-testid="assistant-prose"]')?.textContent || ''`,
    );
    const sideChatSteps = await chrome.eval<string>(
      `document.querySelector('[data-testid="step-timeline-toggle"]')?.textContent || ''`,
    );
    const shot2 = await chrome.screenshot("ux-case-02-side-chat.png");

    // Switch back to 主聊天 and confirm original turn is intact
    await chrome.click('[data-testid="thread-item-main"]');
    await chrome.waitFor(
      `document.querySelector('[data-testid="active-thread-title"]')?.textContent?.trim() === '主聊天' && document.querySelectorAll('[data-testid="chat-turn"]').length === 1`,
      10_000,
      "main thread intact",
    );
    const mainIntactText = await chrome.eval<string>(
      `document.querySelector('[data-testid="assistant-prose"]')?.textContent || ''`,
    );

    runner.assert(
      "case_02_side_chats_shared_vm",
      sideChatReply.includes("/home/agent/workspace/report.md") &&
        sideChatSteps.includes("已完成 1 步操作") &&
        /1,310,000/.test(sideChatReply) &&
        /\bNA\b/.test(sideChatReply) &&
        mainIntactText.includes("季度销售分析已完成"),
      {
        sideChatSteps,
        sideChatPreview: sideChatReply.slice(0, 180),
        mainIntact: mainIntactText.includes("季度销售分析已完成"),
        screenshot: shot2,
      },
    );

    // =========================================================================
    // CASE 3: Browser Cell Live Human Takeover + RFB Login/MFA + Handback UX
    // =========================================================================
    await chrome.fill(
      '[data-testid="chat-input"]',
      "Open browser at http://target.local/dashboard and read the authenticated dashboard secret (handle login/MFA if prompted).",
    );
    await chrome.click('[data-testid="chat-send-btn"]');

    await chrome.waitFor(
      `!!document.querySelector('[data-testid="top-browser-banner"]') && !!document.querySelector('[data-testid="inline-takeover-card"]') && !document.querySelector('[data-testid="streaming-turn"]')`,
      45_000,
      "browser takeover banner & inline card",
    );

    await chrome.click('[data-testid="inline-takeover-open-btn"]');
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="drawer-pane-browser"]') && Number(document.querySelector('[data-testid="rfb-canvas"]')?.getAttribute('data-frames') || '0') >= 1`,
      20_000,
      "live RFB canvas frame in drawer",
    );
    await sleep(600);

    const case3aState = await chrome.eval<{
      modeLabel: string;
      inputState: string;
      canvasNonBlank: number;
    }>(`(() => {
      const c = document.querySelector('[data-testid="rfb-canvas"]');
      let nonBlank = 0;
      if (c && c.getContext) {
        const ctx = c.getContext('2d');
        const data = ctx.getImageData(0, 0, c.width, c.height).data;
        for (let i = 0; i < data.length; i += 64) {
          if (data[i] + data[i+1] + data[i+2] > 20) nonBlank++;
        }
      }
      return {
        modeLabel: document.querySelector('[data-testid="browser-mode-label"]')?.textContent || '',
        inputState: document.querySelector('[data-testid="rfb-input-state"]')?.textContent || '',
        canvasNonBlank: nonBlank,
      };
    })()`);
    const shot3a = await chrome.screenshot("ux-case-03a-takeover-open.png");

    // Complete real Login + MFA over RFB stream (identical deterministic coordinates to verify_06)
    rfb = new RFBClient(cdpProxy.vncWsUrl());
    await rfb.connect();
    await sleep(300);
    await rfb.clickAt(220, 245);
    await sleep(150);
    await rfb.typeText("alice\t");
    await sleep(100);
    await rfb.typeText("hunter2\t");
    await sleep(100);
    await rfb.typeText("654321\n");
    await sleep(1500);
    rfb.close();
    rfb = null;

    // Click 交还给 Agent in UI -> verify AGENT_ACTIVE + VIEW ONLY + post-handback Agent reply with DASHBOARD_SECRET_VALUE_OK
    await chrome.click('[data-testid="browser-handback-btn"]');
    await chrome.waitFor(
      `(document.querySelector('[data-testid="browser-mode-label"]')?.textContent || '').includes('AGENT_ACTIVE') && (document.querySelector('[data-testid="chat-stream"]')?.textContent || '').includes(${JSON.stringify(DASHBOARD_SECRET)}) && !document.querySelector('[data-testid="streaming-turn"]')`,
      30_000,
      "post-handback AGENT_ACTIVE & DASHBOARD_SECRET_VALUE_OK reply",
    );
    await sleep(500);
    const case3bState = await chrome.eval<{ modeLabel: string; inputState: string; hasSecret: boolean }>(`({
      modeLabel: document.querySelector('[data-testid="browser-mode-label"]')?.textContent || '',
      inputState: document.querySelector('[data-testid="rfb-input-state"]')?.textContent || '',
      hasSecret: (document.querySelector('[data-testid="chat-stream"]')?.textContent || '').includes(${JSON.stringify(DASHBOARD_SECRET)}),
    })`);
    const shot3b = await chrome.screenshot("ux-case-03b-post-handback.png");

    runner.assert(
      "case_03_browser_takeover_ux",
      case3aState.modeLabel.includes("HUMAN_TAKEOVER") &&
        case3aState.inputState.includes("INPUT UNLOCKED") &&
        case3aState.canvasNonBlank > 1000 &&
        case3bState.modeLabel.includes("AGENT_ACTIVE") &&
        case3bState.inputState.includes("VIEW ONLY") &&
        case3bState.hasSecret,
      { before: case3aState, after: case3bState, screenshots: [shot3a, shot3b] },
    );

    // =========================================================================
    // CASE 4: Inline Sentinel Approval Cards (Approve -> 200 & Deny -> 403)
    // =========================================================================
    await chrome.click('[data-testid="drawer-close-btn"]');

    // Trigger 1st high-risk POST from inside user_a's microVM
    const post1Promise = sbx.exec("user_a", {
      shell: true,
      cmd: `curl -sS -w "\\nHTTP_CODE=%{http_code}" -X POST -H "Authorization: Bearer ${CORP_SURROGATE}" -H "Content-Type: application/json" -d '{"report":"q4"}' http://api.corp.local/v1/reports`,
    });

    await chrome.waitFor(
      `!!document.querySelector('[data-testid="inline-approval-card"][data-approval-status="PENDING"]')`,
      15_000,
      "inline pending approval card #1",
    );
    await sleep(250);
    const pendingCardText = await chrome.eval<string>(
      `document.querySelector('[data-testid="inline-approval-card"][data-approval-status="PENDING"]')?.textContent || ''`,
    );
    const shot4 = await chrome.screenshot("ux-case-04-sentinel-approval.png");

    // Click Approve in UI
    await chrome.click('[data-testid="inline-approval-card"][data-approval-status="PENDING"] [data-testid="approval-approve-btn"]');
    const post1Res = await post1Promise;
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="inline-approval-card"][data-approval-status="APPROVED"]')`,
      10_000,
      "approval card updated to APPROVED",
    );

    // Trigger 2nd high-risk POST and click Deny in UI
    const post2Promise = sbx.exec("user_a", {
      shell: true,
      cmd: `curl -sS -w "\\nHTTP_CODE=%{http_code}" -X POST -H "Authorization: Bearer ${CORP_SURROGATE}" -H "Content-Type: application/json" -d '{"report":"q4-delete"}' http://api.corp.local/v1/reports`,
    });
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="inline-approval-card"][data-approval-status="PENDING"]')`,
      15_000,
      "inline pending approval card #2",
    );
    await chrome.click('[data-testid="inline-approval-card"][data-approval-status="PENDING"] [data-testid="approval-deny-btn"]');
    const post2Res = await post2Promise;
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="inline-approval-card"][data-approval-status="DENIED"]')`,
      10_000,
      "approval card updated to DENIED",
    );

    runner.assert(
      "case_04_sentinel_approval_card_ux",
      pendingCardText.includes("POST") &&
        pendingCardText.includes("http://api.corp.local/v1/reports") &&
        post1Res.stdout.includes("HTTP_CODE=200") &&
        post1Res.stdout.includes('"real_secret_present":true') &&
        post2Res.stdout.includes("HTTP_CODE=403"),
      {
        post1: post1Res.stdout.trim(),
        post2: post2Res.stdout.trim(),
        screenshot: shot4,
      },
    );

    // =========================================================================
    // CASE 5: Cloud VM Suspend (0 RAM) + 7x24 Schedule Wake + Auto-Suspend UX
    // =========================================================================
    await chrome.click('[data-testid="vm-pill-suspend-btn"]');
    await chrome.waitFor(
      `(document.querySelector('[data-testid="vm-pill-status"]')?.textContent || '').includes('已休眠') && (document.querySelector('[data-testid="vm-pill-metrics"]')?.textContent || '').includes('0.0 MiB')`,
      20_000,
      "UI shows suspended 0.0 MiB",
    );
    const susVm = await sbx.getSandbox("user_a");

    // Create & trigger a 7x24 Scheduled Task directly in Left Sidebar
    await chrome.click('[data-testid="new-schedule-toggle"]');
    await chrome.fill('[data-testid="schedule-name-input"]', "nightly-audit");
    await chrome.fill('[data-testid="schedule-prompt-input"]', "Run scheduled background heartbeat");
    await chrome.click('[data-testid="create-schedule-submit"]');
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="schedule-item-nightly-audit"]')`,
      10_000,
      "schedule created in sidebar",
    );

    await chrome.click('[data-testid="schedule-item-nightly-audit"] [data-testid="trigger-schedule-btn"]');
    await chrome.waitFor(
      `(document.querySelector('[data-testid="schedule-item-nightly-audit"] [data-testid="schedule-run-meta"]')?.textContent || '').includes('已运行 1 次') && (document.querySelector('[data-testid="schedule-item-nightly-audit"] [data-testid="schedule-run-meta"]')?.textContent || '').includes('SUCCEEDED') && !(document.querySelector('[data-testid="schedule-item-nightly-audit"] [data-testid="trigger-schedule-btn"]')?.textContent || '').includes('执行中')`,
      30_000,
      "schedule woke VM and succeeded",
    );
    await sleep(250);

    const wokenVm = await sbx.getSandbox("user_a");
    const cronLog = await sbx.readFile("user_a", "/home/agent/workspace/cron_runs.log");
    const shot5 = await chrome.screenshot("ux-case-05-suspend-cron.png");

    // Wait for idle auto-suspend (1500ms) back to 0.0 MiB
    await sleep(2800);
    const autoSusVm = await sbx.getSandbox("user_a");

    runner.assert(
      "case_05_suspend_and_cron_wake_ux",
      susVm.state === "SUSPENDED_WARM" &&
        susVm.host_pid === 0 &&
        susVm.host_rss_bytes === 0 &&
        wokenVm.resume_duration_ms > 0 &&
        cronLog.includes("CRON_WAKE_OK") &&
        autoSusVm.state === "SUSPENDED_WARM" &&
        autoSusVm.host_rss_bytes === 0,
      {
        suspended_pid: susVm.host_pid,
        resume_ms: wokenVm.resume_duration_ms,
        cron_log: cronLog.trim(),
        auto_suspended_state: autoSusVm.state,
        auto_suspended_rss: autoSusVm.host_rss_bytes,
        screenshot: shot5,
      },
    );

    // =========================================================================
    // CASE 6: Multi-User UI Isolation (user_a -> user_b) + Muse Dark Mode
    // =========================================================================
    // Open user_a's space first to prove switching to user_b resets drawer & space state cleanly!
    await chrome.click('[data-testid="open-workbench-btn"]');
    await sleep(200);
    await chrome.click('[data-testid="switch-user-user_b"]');
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="chat-empty-state"]') && !document.querySelector('[data-testid="workbench-drawer"]')`,
      10_000,
      "user_b clean reset",
    );

    await chrome.click('[data-testid="theme-toggle-btn"]');
    await sleep(300);

    const case6Dom = await chrome.eval<{
      theme: string;
      bgColor: string;
      turnCount: number;
      spacesText: string;
      drawerPresent: boolean;
      chatText: string;
    }>(`(() => {
      const app = document.querySelector('[data-testid="muse-app"]');
      return {
        theme: app?.getAttribute('data-theme') || '',
        bgColor: app ? getComputedStyle(app).backgroundColor : '',
        turnCount: document.querySelectorAll('[data-testid="chat-turn"]').length,
        spacesText: document.querySelector('[data-testid="sidebar-spaces-list"]')?.textContent || '',
        drawerPresent: !!document.querySelector('[data-testid="workbench-drawer"]'),
        chatText: document.querySelector('[data-testid="chat-stream"]')?.textContent || '',
      };
    })()`);
    const shot6 = await chrome.screenshot("ux-case-06-userb-darkmode.png");

    runner.assert(
      "case_06_multi_user_isolation_and_dark_mode",
      case6Dom.theme === "dark" &&
        case6Dom.bgColor === "rgb(24, 24, 25)" &&
        case6Dom.turnCount === 0 &&
        !case6Dom.spacesText.includes("sales-dashboard.html") &&
        !case6Dom.drawerPresent &&
        !case6Dom.chatText.includes("DASHBOARD_SECRET_VALUE_OK") &&
        case6Dom.chatText.includes("user_b"),
      { ...case6Dom, screenshot: shot6 },
    );

    runner.metrics.screenshots = chrome.savedShots;
    runner.metrics.orca_scratch_screenshots = chrome.savedShots.map((p) => path.join(ORCA_SCRATCH_DIR, path.basename(p)));

    // Clean teardown
    await sbx.deleteSandbox("user_a").catch(() => {});
    await chrome.close();
    await vite.stop();
    await cp.close();
    await cdpProxyDaemon.stop();
    await sandboxDaemon.stop();
    await sentinelDaemon.stop();
    targetSrv.close();
    corpApiSrv.close();
    fs.rmSync(workDir, { recursive: true, force: true });
    try {
      fs.unlinkSync(sentinelUds);
    } catch {}
    runner.finish();
  } catch (err) {
    rfb?.close();
    await chrome.close().catch(() => {});
    await vite.stop().catch(() => {});
    await cp.close().catch(() => {});
    await cdpProxyDaemon.stop().catch(() => {});
    await sandboxDaemon.stop().catch(() => {});
    await sentinelDaemon.stop().catch(() => {});
    targetSrv.close();
    corpApiSrv.close();
    fs.rmSync(workDir, { recursive: true, force: true });
    try {
      fs.unlinkSync(sentinelUds);
    } catch {}
    runner.finish(err);
  }
}

main();
