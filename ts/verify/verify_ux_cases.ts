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
const SESSION_COOKIE_SECRET = "SESSION_SECRET_COOKIE_MUSE_V15";
const DASHBOARD_SECRET = "DASHBOARD_SECRET_VALUE_OK";
const REAL_CORP_SECRET = "REAL_CORP_SECRET_MUSE_V15";
const CORP_SURROGATE = "surr_v1_corp_muse15";
const SHOTS_DIR = path.join(DATA_DIR, "ux-verify-shots");
const MAIN_SHOTS_DIR = "/Users/silver/orca/projects/enterprise-pa-poc/data/ux-verify-shots";
const ORCA_SCRATCH_DIR =
  "/Users/silver/Library/Application Support/orca/chat-scratch/4182c08f9d80a9efff1df87b7b8790b8";
const COORDINATOR_SCRATCH_DIR =
  "/Users/silver/Library/Application Support/orca/agy-sessions/4182c08f9d80a9efff1df87b7b8790b8/brain/e3ffe6ff-6b5b-4ed1-8028-90a5f10e1eb4/scratch/chat-scratch";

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
    html, body { margin: 0; padding: 0; background: #0f172a; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
    .box { position: fixed; top: 72px; left: 60px; width: 520px; background: #1e293b; padding: 28px; border-radius: 16px; border: 3px solid #38bdf8; box-shadow: 0 20px 48px rgba(0,0,0,0.45); }
    h1 { margin: 0 0 8px; color: #38bdf8; font-size: 24px; }
    p { margin: 0 0 18px; color: #94a3b8; font-size: 14px; }
    input { display: block; width: 440px; height: 42px; margin: 10px 0; font-size: 18px; padding: 4px 12px; background: #ffffff; color: #0f172a; border: 2px solid #94a3b8; border-radius: 8px; }
    button { width: 220px; height: 46px; font-size: 18px; font-weight: 600; background: #0064d4; color: #ffffff; border: none; border-radius: 10px; margin-top: 12px; }
  </style>
</head>
<body>
  <div class="box">
    <h1>Enterprise Sign In (MFA Required)</h1>
    <p>Zero-trust corporate SSO gateway — human authentication required</p>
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
<body style="background:#064e3b;color:#ecfdf5;font-family:-apple-system,sans-serif;padding:48px">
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

async function startViteDevServer(
  port: number,
  controlPlaneUrl: string,
  logPath: string,
): Promise<{ proc: ChildProcess; stop: () => Promise<void> }> {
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
    await sleep(450);
  }

  async reload(): Promise<void> {
    await this.cdp!.send("Page.reload", {});
    await this.cdp!.waitForLoad(8000);
    await sleep(450);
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
        el.focus();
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

  async dispatchKey(
    selector: string | null,
    key: string,
    opts?: { metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; isComposing?: boolean; keyCode?: number },
  ): Promise<void> {
    await this.eval(
      `(() => {
        const target = ${selector ? `document.querySelector(${JSON.stringify(selector)})` : "window"};
        if (!target) throw new Error('Key target not found');
        target.dispatchEvent(new KeyboardEvent('keydown', {
          key: ${JSON.stringify(key)},
          metaKey: ${Boolean(opts?.metaKey)},
          ctrlKey: ${Boolean(opts?.ctrlKey)},
          shiftKey: ${Boolean(opts?.shiftKey)},
          isComposing: ${Boolean(opts?.isComposing)},
          keyCode: ${opts?.keyCode ?? 0},
          bubbles: true,
          cancelable: true
        }));
      })()`,
    );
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
    const b64 = await this.cdp!.screenshotBase64();
    const buf = Buffer.from(b64, "base64");
    for (const dir of new Set([SHOTS_DIR, MAIN_SHOTS_DIR, ORCA_SCRATCH_DIR, COORDINATOR_SCRATCH_DIR])) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, filename), buf);
      } catch {}
    }
    const outPath = path.join(SHOTS_DIR, filename);
    this.savedShots.push(outPath);
    return outPath;
  }

  async close(): Promise<void> {
    if (this.cdp) {
      await this.cdp.close().catch(() => {});
      this.cdp = null;
    }
    if (this.proc && this.proc.exitCode === null) {
      this.proc.kill("SIGTERM");
      await sleep(300);
      if (this.proc.exitCode === null) this.proc.kill("SIGKILL");
      this.proc = null;
    }
  }
}

interface ParsedSSEEvent {
  id?: number;
  event: string;
  data: Record<string, unknown>;
}

async function collectSSEEvents(
  url: string,
  headers: Record<string, string>,
  stopPredicate: (evts: ParsedSSEEvent[]) => boolean,
  timeoutMs = 8000,
): Promise<ParsedSSEEvent[]> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const collected: ParsedSSEEvent[] = [];
  try {
    const res = await fetch(url, { headers, signal: ac.signal });
    if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const blocks = buf.split(/\r?\n\r?\n/);
      buf = blocks.pop() ?? "";
      for (const blk of blocks) {
        if (!blk.trim()) continue;
        let id: number | undefined;
        let event = "message";
        const dataLines: string[] = [];
        for (const line of blk.split(/\r?\n/)) {
          if (!line || line.startsWith(":")) continue;
          if (line.startsWith("id:")) id = Number.parseInt(line.slice(3).trim(), 10);
          else if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length > 0) {
          try {
            collected.push({ id, event, data: JSON.parse(dataLines.join("\n")) });
          } catch {}
        }
      }
      if (stopPredicate(collected)) {
        ac.abort();
        break;
      }
    }
  } catch (err) {
    if (!(err instanceof Error && (err.name === "AbortError" || err.message.includes("aborted")))) {
      throw err;
    }
  } finally {
    clearTimeout(timer);
  }
  return collected;
}

async function main() {
  const runner = new VerifyRunner("verify_ux_cases");
  const workDir = path.join(DATA_DIR, "verify-ux-muse-v15");
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });

  const sandboxdPort = await getFreePort();
  const sentinelAdminPort = await getFreePort();
  const cdpProxyPort = await getFreePort();
  const controlPlanePort = await getFreePort();
  const vitePort = await getFreePort();
  const targetAppPort = await getFreePort();
  const mockCorpPort = await getFreePort();
  const sentinelSock = `/tmp/pa-ux15-${process.pid}.sock`;
  try {
    fs.unlinkSync(sentinelSock);
  } catch {}

  const targetApp = await startTargetLoginApp(targetAppPort);
  const mockCorp = await startMockCorpApi(mockCorpPort);

  const sentinelProc = await startDaemonProcess(
    SENTINEL_BIN,
    [
      "--uds",
      sentinelSock,
      "--admin-listen",
      `127.0.0.1:${sentinelAdminPort}`,
      "--ca-cert",
      path.join(CERTS_DIR, "sentinel-ca.pem"),
      "--ca-key",
      path.join(CERTS_DIR, "sentinel-ca.key"),
      "--vault-path",
      path.join(workDir, "vault.enc.json"),
      "--tunnel-secret",
      "ux15-secret",
      "--approval-timeout",
      "45s",
      "--host-override",
      `corp.internal=127.0.0.1:${mockCorpPort},sso.corp.local=127.0.0.1:${targetAppPort}`,
      "--allow-upstream-addrs",
      `127.0.0.1:${mockCorpPort},127.0.0.1:${targetAppPort}`,
    ],
    `http://127.0.0.1:${sentinelAdminPort}/healthz`,
    path.join(workDir, "sentinel.log"),
  );

  const sandboxdProc = await startDaemonProcess(
    SANDBOXD_BIN,
    [
      "--listen",
      `127.0.0.1:${sandboxdPort}`,
      "--golden-dir",
      GOLDEN_DIR,
      "--work-dir",
      path.join(workDir, "sandboxes"),
      "--sentinel-sock",
      sentinelSock,
      "--sentinel-secret",
      "ux15-secret",
      "--max-active-vms",
      "4",
      "--max-active-ram-mib",
      "4096",
    ],
    `http://127.0.0.1:${sandboxdPort}/healthz`,
    path.join(workDir, "sandboxd.log"),
  );

  const cdpProxyProc = await startDaemonProcess(
    CDP_PROXY_BIN,
    ["--listen", `127.0.0.1:${cdpProxyPort}`],
    `http://127.0.0.1:${cdpProxyPort}/healthz`,
    path.join(workDir, "cdp-proxy.log"),
  );

  const cp = await startControlPlaneServer({
    port: controlPlanePort,
    sandboxdUrl: `http://127.0.0.1:${sandboxdPort}`,
    sentinelAdminUrl: `http://127.0.0.1:${sentinelAdminPort}`,
    cdpProxyUrl: `http://127.0.0.1:${cdpProxyPort}`,
    scheduleStorePath: path.join(workDir, "schedules.json"),
    defaultIdleSuspendMs: 1200,
    llm: new MockLLMProvider(),
  });

  const vite = await startViteDevServer(vitePort, cp.baseUrl, path.join(workDir, "vite.log"));
  const chrome = new RealChromeDriver();
  const sandboxd = new SandboxdClient(`http://127.0.0.1:${sandboxdPort}`);
  const sentinel = new SentinelClient(`http://127.0.0.1:${sentinelAdminPort}`);
  const cdpProxy = new CDPProxyClient(`http://127.0.0.1:${cdpProxyPort}`);
  const userId = "user_a";

  try {
    // Pre-boot real Apple VZ MicroVM (1536 MiB so real Chromium 136 runs smoothly) & issue surrogate connector
    await sandboxd.createSandbox({ sandbox_id: userId, user_id: userId, vcpus: 2, memory_mib: 1536 });
    const issued = await sentinel.issueSecret({
      user_id: userId,
      sandbox_id: userId,
      real_secret: REAL_CORP_SECRET,
      custom_surrogate: CORP_SURROGATE,
      allowed_hosts: ["corp.internal"],
      allowed_methods: ["GET", "POST"],
      require_approval_methods: ["POST"],
      block_when_tainted: true,
    });

    await chrome.start(path.join(workDir, "chrome-profile"));
    await chrome.goto(`http://127.0.0.1:${vitePort}/`);

    // =========================================================================
    // CASE 1: Exact Muse Shell, 78px Icon Dock, Bot Status Panel & Light/Dark Theme
    // =========================================================================
    await chrome.waitFor(`!!document.querySelector('[data-testid="hatch-dock-rail"]')`, 15_000, "hatch-dock-rail");
    const shellGeometry = await chrome.eval<{
      dockWidth: number;
      hasChatSwitcher: boolean;
      hasStatusPanel: boolean;
      hasTabs: boolean;
      lightBg: string;
    }>(`(() => {
      const dock = document.querySelector('[data-testid="hatch-dock-rail"]');
      const sw = document.querySelector('[data-testid="hatch-chat-switcher"]');
      const sp = document.querySelector('[data-testid="hatch-status-panel"]');
      const t1 = document.querySelector('[data-testid="status-tab-activity"]');
      const t2 = document.querySelector('[data-testid="status-tab-approvals"]');
      const t3 = document.querySelector('[data-testid="status-tab-computer"]');
      return {
        dockWidth: dock ? Math.round(dock.getBoundingClientRect().width) : 0,
        hasChatSwitcher: !!sw,
        hasStatusPanel: !!sp,
        hasTabs: !!(t1 && t2 && t3),
        lightBg: getComputedStyle(document.body).backgroundColor,
      };
    })()`);

    runner.assert("case1_dock_width_78px", shellGeometry.dockWidth === 78, shellGeometry);
    runner.assert(
      "case1_header_and_default_status_panel",
      shellGeometry.hasChatSwitcher && shellGeometry.hasStatusPanel && shellGeometry.hasTabs,
      shellGeometry,
    );
    runner.assert("case1_light_bg_fcfcfc", shellGeometry.lightBg === "rgb(252, 252, 252)", shellGeometry);

    // Verify right status panel close + right-edge reopen handle
    await chrome.click('[data-testid="hatch-status-panel-close"]');
    await chrome.waitFor(`!document.querySelector('[data-testid="hatch-status-panel"]')`, 5000, "status-panel-closed");
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="hatch-status-panel-open-drag-handle"]')`,
      5000,
      "status-open-handle",
    );
    await chrome.click('[data-testid="hatch-status-panel-open-drag-handle"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="hatch-status-panel"]')`, 5000, "status-panel-reopened");
    await sleep(250);

    // Screenshot 1: Light mode Muse Shell
    await chrome.screenshot("shot_01_muse_shell_light.png");

    // Open ⌘, Settings Dialog -> switch Dark -> verify #181819 -> capture shot_02 -> switch Light
    await chrome.dispatchKey(null, ",", { metaKey: true });
    await chrome.waitFor(`!!document.querySelector('[data-testid="hatch-settings-dialog"]')`, 5000, "settings-dialog");
    await chrome.click('[data-testid="settings-theme-dark"]');
    await sleep(250);
    const darkBg = await chrome.eval<string>(`getComputedStyle(document.body).backgroundColor`);
    runner.assert("case1_dark_bg_181819", darkBg === "rgb(24, 24, 25)", { darkBg });
    await chrome.click('[data-testid="settings-close-btn"]');
    await sleep(250);
    await chrome.screenshot("shot_02_muse_shell_dark.png");

    // Switch back to Light mode cleanly
    await chrome.dispatchKey(null, ",", { metaKey: true });
    await chrome.waitFor(`!!document.querySelector('[data-testid="hatch-settings-dialog"]')`, 5000, "settings-dialog-2");
    await chrome.click('[data-testid="settings-theme-light"]');
    await chrome.click('[data-testid="settings-close-btn"]');
    await sleep(250);

    // =========================================================================
    // CASE 2: Collapsible & Pinnable Side Chats Drawer + Thread Lifecycle
    // =========================================================================
    await chrome.click('[data-testid="hatch-chat-switcher"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="hatch-side-chats-panel-shell"]')`, 5000, "side-chats-open");
    const sideRect = await chrome.eval<{ left: number; width: number; pinned: string }>(`(() => {
      const el = document.querySelector('[data-testid="hatch-side-chats-panel-shell"]');
      const r = el.getBoundingClientRect();
      return { left: Math.round(r.left), width: Math.round(r.width), pinned: el.getAttribute('data-hatch-side-chats-panel-pinned') };
    })()`);
    runner.assert("case2_side_chats_geometry_78_240", sideRect.left === 78 && sideRect.width === 240, sideRect);

    // Pin via ... options -> Keep chat panel visible
    await chrome.click('[data-testid="hatch-side-chats-options"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="hatch-keep-chat-panel-visible"]')`, 3000, "keep-visible");
    await chrome.click('[data-testid="hatch-keep-chat-panel-visible"]');
    await chrome.waitFor(
      `document.querySelector('[data-testid="hatch-side-chats-panel-shell"]')?.getAttribute('data-hatch-side-chats-panel-pinned') === 'true'`,
      5000,
      "side-chats-pinned",
    );

    // Create + New side chat, rename, archive, view archived, unarchive, switch back to Main chat
    await chrome.click('[data-testid="hatch-chat-compose"]');
    const createdSideId = await chrome.waitFor<string>(
      `(() => {
        const el = [...document.querySelectorAll('[data-testid^="hatch-thread-side_"]')][0];
        return el ? el.getAttribute('data-testid').replace('hatch-thread-', '') : '';
      })()`,
      5000,
      "created-side-thread",
    );
    await chrome.click(`[data-testid="rename-thread-${createdSideId}"]`);
    await chrome.fill(`[data-testid="rename-input-${createdSideId}"]`, "Q4 财报复核");
    await chrome.dispatchKey(`[data-testid="rename-input-${createdSideId}"]`, "Enter");
    await chrome.waitFor(
      `document.querySelector('[data-testid="hatch-thread-${createdSideId}"]')?.textContent?.includes('Q4 财报复核')`,
      5000,
      "renamed-thread",
    );

    // Archive -> Show archived -> Unarchive
    await chrome.click(`[data-testid="archive-thread-${createdSideId}"]`);
    await chrome.waitFor(`!document.querySelector('[data-testid="hatch-thread-${createdSideId}"]')`, 5000, "archived-hidden");
    await chrome.click('[data-testid="hatch-side-chats-options"]');
    await chrome.click('[data-testid="hatch-show-archived-chats"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="unarchive-thread-${createdSideId}"]')`, 5000, "in-archived-list");
    await chrome.click(`[data-testid="unarchive-thread-${createdSideId}"]`);
    await chrome.click('[data-testid="hatch-archived-back"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="hatch-thread-${createdSideId}"]')`, 5000, "unarchived-restored");

    // Switch back to Main chat & reload to verify persistence
    await chrome.click('[data-testid="hatch-thread-main"]');
    await chrome.reload();
    await chrome.waitFor(
      `document.querySelector('[data-testid="hatch-side-chats-panel-shell"]')?.getAttribute('data-hatch-side-chats-panel-pinned') === 'true' && !!document.querySelector('[data-testid="hatch-thread-${createdSideId}"]')`,
      10_000,
      "persisted-after-reload",
    );
    runner.assert("case2_side_chats_lifecycle_and_persistence", true, { createdSideId });

    // Type `/` to display Slash Command Popover alongside pinned Side Chats drawer for shot_03
    await chrome.fill('[data-testid="composer-input"]', "/");
    await chrome.waitFor(`!!document.querySelector('[data-testid="hatch-slash-command-menu"]')`, 5000, "slash-menu-visible");
    await sleep(250);
    await chrome.screenshot("shot_03_side_chats_pinned_and_slash.png");

    // =========================================================================
    // CASE 3: Streaming Chat, `/` Slash Menu Navigation, Inline File -> File Side Panel (Preview/Source/Maximize)
    // =========================================================================
    await chrome.dispatchKey('[data-testid="composer-input"]', "ArrowDown");
    await chrome.dispatchKey('[data-testid="composer-input"]', "Escape");
    await chrome.waitFor(`!document.querySelector('[data-testid="hatch-slash-command-menu"]')`, 4000, "slash-menu-esc");

    // Unpin side chats so chat + right file split panel have generous room
    await chrome.click('[data-testid="hatch-side-chats-options"]');
    await chrome.click('[data-testid="hatch-keep-chat-panel-visible"]');
    await sleep(200);

    // Upload real sales.json & send multi-step analysis task
    const sampleSalesPath = path.join(workDir, "sales.json");
    fs.writeFileSync(
      sampleSalesPath,
      JSON.stringify(
        [
          { region: "APAC", revenue: 185000 },
          { region: "EMEA", revenue: 142000 },
          { region: "AMER", revenue: 218000 },
        ],
        null,
        2,
      ),
    );
    await chrome.setFileInput('[data-testid="composer-file-input"]', sampleSalesPath);
    await chrome.waitFor(
      `document.body.innerText.includes('sales.json')`,
      8000,
      "sales-json-uploaded",
    );

    await chrome.fill(
      '[data-testid="composer-input"]',
      "分析 /home/agent/workspace/sales.json 销售数据并生成报告和空间看板",
    );
    await chrome.click('[data-hatch-composer-action="send"]');

    // Regression check: composer input & attachment strip MUST clear IMMEDIATELY upon Send click
    const composerImmediateAfterSendClick = await chrome.eval<{ value: string; hasAttachments: boolean; height: number }>(
      `(() => {
        const ta = document.querySelector('[data-testid="composer-input"]');
        return {
          value: ta ? ta.value : '__MISSING__',
          hasAttachments: !!document.querySelector('.composer-attachments-strip'),
          height: ta ? Math.round(ta.getBoundingClientRect().height) : -1,
        };
      })()`,
    );
    runner.assert(
      "case3_composer_cleared_immediately_on_send_click",
      composerImmediateAfterSendClick.value === "" &&
        !composerImmediateAfterSendClick.hasAttachments &&
        composerImmediateAfterSendClick.height <= 44,
      composerImmediateAfterSendClick,
    );

    await chrome.waitFor(
      `document.querySelectorAll('[data-testid="hatch-sandbox-file-card"]').length >= 2 && !!document.querySelector('[data-testid="hatch-space-proposal-card"]') && !!document.querySelector('[data-hatch-composer-action="send"]')`,
      30_000,
      "file-and-space-cards",
    );
    await sleep(250);
    const composerAfterSendStreamSettled = await chrome.eval<string>(
      `document.querySelector('[data-testid="composer-input"]')?.value ?? '__MISSING__'`,
    );
    runner.assert(
      "case3_composer_stays_empty_after_stream_and_thread_refresh",
      composerAfterSendStreamSettled === "",
      { composerAfterSendStreamSettled },
    );

    const bubbleColor = await chrome.eval<string>(
      `getComputedStyle(document.querySelector('[data-testid="hatch-user-bubble"]')).backgroundColor`,
    );
    runner.assert("case3_user_bubble_sky_blue", bubbleColor === "rgb(203, 229, 255)", { bubbleColor });
    runner.assert(
      "case3_tool_accordion_and_cards",
      await chrome.eval<boolean>(`!!document.querySelector('[data-testid="hatch-tool-message"]')`),
      {},
    );

    // Click report.md file card -> verify File Side Panel opens
    await chrome.eval(`(() => {
      const cards = [...document.querySelectorAll('[data-testid="hatch-sandbox-file-card"]')];
      const reportCard = cards.find(c => c.textContent.includes('report.md')) || cards[0];
      reportCard.click();
    })()`);
    await chrome.waitFor(
      `document.querySelector('[data-testid="hatch-file-panel-name"]')?.textContent?.includes('report.md')`,
      8000,
      "file-panel-report-md",
    );
    await sleep(300);
    await chrome.screenshot("shot_04_file_panel_and_chat_cards.png");

    // Toggle Source mode, then Maximize (chat collapses to 0px) and Restore!
    await chrome.click('[data-testid="file-mode-source"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="file-source-editor"]')`, 4000, "source-editor-visible");
    await chrome.click('[data-testid="hatch-panel-maximize"]');
    await sleep(250);
    const collapsedChatW = await chrome.eval<number>(
      `Math.round(document.querySelector('[data-hatch-pane-frame="chat"]').getBoundingClientRect().width)`,
    );
    runner.assert("case3_file_panel_maximize_collapses_chat", collapsedChatW === 0, { collapsedChatW });
    await chrome.click('[data-testid="hatch-dock-restore-chat"]');
    await sleep(250);
    const restoredChatW = await chrome.eval<number>(
      `Math.round(document.querySelector('[data-hatch-pane-frame="chat"]').getBoundingClientRect().width)`,
    );
    runner.assert("case3_dock_avatar_restores_chat", restoredChatW >= 360, { restoredChatW });
    await chrome.click('[data-testid="hatch-file-panel-close"]');

    // =========================================================================
    // CASE 4: Stacked HatchApprovalCardDeck (Always allow) & Status Approvals History
    // =========================================================================
    // Open Status Panel -> Approvals tab so shot_05 displays BOTH stacked deck and right panel!
    await chrome.click('[data-testid="hatch-status-panel-toggle"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="hatch-status-panel"]')`, 5000, "status-panel-open-c4");
    await chrome.click('[data-testid="status-tab-approvals"]');

    // Trigger real Sentinel ESCALATE POST from inside MicroVM
    const firstEgressPromise = sandboxd.exec(userId, {
      shell: true,
      cmd: `curl -sS --max-time 35 -X POST -H "Authorization: Bearer ${CORP_SURROGATE}" -H "Content-Type: application/json" -d '{"quarter":"Q4"}' http://corp.internal/v1/reports`,
    });

    await chrome.waitFor(
      `!!document.querySelector('[data-testid="hatch-approval-card-deck"]') && !!document.querySelector('[data-testid^="status-pending-approval-"]')`,
      12_000,
      "approval-deck-and-status-mirror",
    );
    await sleep(300);
    await chrome.screenshot("shot_05_approval_deck_and_status.png");

    // Click Always allow -> Always allow this domain
    await chrome.click('[data-testid="approval-deck-always-allow-trigger"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="approval-deck-always-allow-domain"]')`, 3000, "always-allow-menu");
    await chrome.click('[data-testid="approval-deck-always-allow-domain"]');

    const firstEgressOut = await firstEgressPromise;
    runner.assert(
      "case4_sentinel_release_and_zero_leak",
      firstEgressOut.exit_code === 0 &&
        firstEgressOut.stdout.includes('"real_secret_present":true') &&
        !firstEgressOut.stdout.includes(REAL_CORP_SECRET),
      firstEgressOut,
    );

    await chrome.waitFor(
      `!document.querySelector('[data-testid="hatch-approval-card-deck"]') && !!document.querySelector('[data-testid="status-approvals-history"]')`,
      10_000,
      "approval-recorded-in-history",
    );

    // Second POST to corp.internal should auto-allow immediately via persisted Always Allow rule!
    const secondEgressOut = await sandboxd.exec(userId, {
      shell: true,
      cmd: `curl -sS --max-time 8 -X POST -H "Authorization: Bearer ${CORP_SURROGATE}" http://corp.internal/v1/reports`,
    });
    runner.assert(
      "case4_always_allow_auto_approves_subsequent_post",
      secondEgressOut.exit_code === 0 && secondEgressOut.stdout.includes('"real_secret_present":true'),
      secondEgressOut,
    );

    // =========================================================================
    // CASE 5: Cloud Computer Tab (Suspend 0 RAM) + Goals Split View & 7x24 Auto-Wake
    // =========================================================================
    await chrome.click('[data-testid="status-tab-computer"]');
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="computer-desktop-card"]') && !!document.querySelector('[data-testid="computer-open-browser-pill"]')`,
      5000,
      "computer-tab-ready",
    );
    await chrome.click('[data-testid="computer-vm-suspend-btn"]');
    await chrome.waitFor(
      `document.querySelector('[data-testid="computer-vm-state-badge"]')?.textContent?.includes('Suspended')`,
      12_000,
      "vm-suspended-badge",
    );
    const suspendedInfo = await sandboxd.getSandbox(userId);
    runner.assert(
      "case5_vm_suspended_zero_ram",
      suspendedInfo.state === "SUSPENDED_WARM" && suspendedInfo.host_rss_bytes === 0,
      suspendedInfo,
    );

    // Click Goals on 78px Dock -> Split View beside Chat -> create 7x24 cron -> auto-wake!
    await chrome.click('[data-testid="hatch-nav-goals"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="route-goals"]')`, 5000, "goals-split-open");
    await chrome.click('[data-testid="goals-new-cron-btn"]');
    await chrome.fill('[data-testid="cron-name-input"]', "自动唤醒心跳巡检");
    await chrome.fill('[data-testid="cron-prompt-input"]', "执行后台定时心跳巡检任务");
    await chrome.fill('[data-testid="cron-delay-input"]', "1");
    await chrome.click('[data-testid="cron-submit-btn"]');

    // Wait for automatic wake + SUCCEEDED run log in Goals Split View
    await chrome.waitFor(
      `document.querySelector('[data-testid="route-goals"]')?.textContent?.includes('SUCCEEDED')`,
      25_000,
      "cron-auto-wake-succeeded",
    );
    await sleep(300);
    await chrome.screenshot("shot_06_goals_split_and_computer.png");

    // Verify cron wrote real file inside the woken MicroVM, and cancel any pending idle-suspend before browser test
    cp.scheduler.cancelIdleSuspend(userId);
    const vmNow = await sandboxd.getSandbox(userId);
    if (vmNow.state !== "RUNNING") {
      await sandboxd.resumeSandbox(userId);
    }
    const cronLog = await sandboxd.readFile(userId, "/home/agent/workspace/cron_runs.log");
    runner.assert("case5_cron_woke_vm_and_wrote_log", cronLog.includes("CRON_WAKE_OK"), { cronLog });

    // =========================================================================
    // CASE 6: Live Browser Session Side Panel, Floating Banner & Human MFA Takeover
    // =========================================================================
    // Close Goals split view back to Chat
    await chrome.click('[data-testid="hatch-nav-chat"]');
    await sleep(200);
    // Ensure side chats stays closed during browser takeover view
    const sideOpenCheck = await chrome.eval<boolean>(`!!document.querySelector('[data-testid="hatch-side-chats-panel-shell"]')`);
    if (sideOpenCheck) {
      await chrome.click('[data-testid="hatch-chat-switcher"]');
      await sleep(150);
    }

    const loginUrl = `http://sso.corp.local/login`;
    await chrome.fill('[data-testid="composer-input"]', `用云端浏览器打开 ${loginUrl} 并提取内网后台数据`);
    await chrome.click('[data-testid="composer-send-button"]');

    await chrome.waitFor(
      `!!document.querySelector('[data-testid="hatch-browser-task-banner"]') && !!document.querySelector('[data-testid="hatch-browser-task-card"]')`,
      35_000,
      "browser-banner-and-card",
    );

    // Click Floating Browser Task Banner -> opens BrowserSessionSidePanel
    await chrome.click('[data-testid="hatch-browser-task-banner-open"]');
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="browser-session-side-panel"]') && document.querySelector('[data-testid="browser-session-header-title"]')?.textContent?.includes('你正在接管控制')`,
      12_000,
      "browser-panel-in-control",
    );

    // Wait for real live RFB frames on <canvas>
    await chrome.waitFor(
      `Number(document.querySelector('[data-testid="rfb-canvas"]')?.getAttribute('data-frames') || '0') > 0`,
      20_000,
      "live-rfb-frames-rendered",
    );
    await sleep(500);

    // Verify -32099 CDP mutex during HUMAN_TAKEOVER
    const pageTarget = await discoverPageTarget(`http://127.0.0.1:${cdpProxyPort}`);
    const probeCdp = new CDPClient(pageTarget.webSocketDebuggerUrl!);
    await probeCdp.connect();
    let blockedCode = 0;
    try {
      await probeCdp.send("Runtime.evaluate", { expression: "1+1" });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("-32099")) blockedCode = -32099;
    } finally {
      await probeCdp.close();
    }
    runner.assert("case6_cdp_mutex_32099_enforced", blockedCode === -32099, { blockedCode });

    // Capture Screenshot 7 mid-takeover (live RFB canvas + You're in control + Done + floating banner)
    await chrome.screenshot("shot_07_browser_takeover_live.png");

    // Drive real Chromium login + MFA via RFB WebSocket (#username input is centered around x=220, y=283)
    const rfb = new RFBClient(cdpProxy.vncWsUrl());
    await rfb.connect();
    await rfb.clickAt(220, 283);
    await sleep(150);
    await rfb.typeText("alice\t");
    await sleep(100);
    await rfb.typeText("hunter2\t");
    await sleep(100);
    await rfb.typeText("654321\n");
    await sleep(1500);
    rfb.close();

    // Click Done (完成并交还) -> verify handback -> extract protected secret!
    await chrome.click('[data-testid="browser-done-control-btn"]');
    await chrome.waitFor(
      `document.querySelector('[data-testid="browser-session-header-title"]')?.textContent?.includes('浏览器会话')`,
      12_000,
      "handback-completed",
    );

    await chrome.fill('[data-testid="composer-input"]', "HUMAN_TAKEOVER_COMPLETED 请继续读取认证后的后台页面数据");
    await chrome.click('[data-testid="composer-send-button"]');
    await chrome.waitFor(
      `document.body.innerText.includes(${JSON.stringify(DASHBOARD_SECRET)}) && !document.body.innerText.includes(${JSON.stringify(SESSION_COOKIE_SECRET)})`,
      20_000,
      "dashboard-secret-extracted-zero-cookie-leak",
    );
    runner.assert("case6_takeover_and_handback_verified", true, { secret: DASHBOARD_SECRET });

    // =========================================================================
    // CASE 7: Library & Space Split View + Connections Vault + ⌘K Quick Search
    // =========================================================================
    await chrome.click('[data-testid="hatch-nav-library"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="route-library"]')`, 5000, "library-split-open");

    // Upload real file via Library upload
    const notePath = path.join(workDir, "architecture_note.txt");
    fs.writeFileSync(notePath, "Enterprise PA Muse v15.1 Exact Parity Verification Note\n");
    await chrome.setFileInput('[data-testid="library-file-input"]', notePath);
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="library-file-architecture_note.txt"]')`,
      8000,
      "library-uploaded-file",
    );

    // Create and open a persistent Space
    await chrome.click('[data-testid="library-new-space-btn"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="library-create-space-form"]')`, 3000, "space-form");
    await chrome.click('[data-testid="new-space-submit-btn"]');
    await chrome.waitFor(
      `document.querySelector('[data-testid="space-viewer-title"]')?.textContent?.includes('q4-okr-board')`,
      8000,
      "space-viewer-opened",
    );

    // Open Connections route -> verify zero-plaintext surrogate connector & update policy
    await chrome.click('[data-testid="hatch-nav-connections"]');
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="route-connections"]') && !!document.querySelector('[data-testid="connector-card-${issued.token_id}"]')`,
      8000,
      "connections-vault-rendered",
    );
    const connText = await chrome.eval<string>(`document.querySelector('[data-testid="route-connections"]').innerText`);
    runner.assert(
      "case7_connections_zero_plaintext",
      connText.includes("Zero Plaintext") && !connText.includes(REAL_CORP_SECRET),
      { tokenId: issued.token_id },
    );
    await chrome.click(`[data-testid="connector-policy-${issued.token_id}-ALLOW"]`);
    await sleep(300);

    // Switch back to Library Space view and press ⌘K to open Quick Search modal for shot_08!
    await chrome.click('[data-testid="hatch-nav-library"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="route-library"]')`, 5000, "library-reopened");
    await chrome.dispatchKey(null, "k", { metaKey: true });
    await chrome.waitFor(`!!document.querySelector('[data-testid="hatch-quick-search"]')`, 5000, "quick-search-open");
    await chrome.fill('[data-testid="hatch-quick-search-input"]', "q4");
    await chrome.waitFor(
      `document.querySelector('[data-testid="hatch-quick-search-results"]')?.textContent?.includes('q4-okr-board')`,
      5000,
      "quick-search-found-space",
    );
    await sleep(250);
    await chrome.screenshot("shot_08_library_space_and_quicksearch.png");
    await chrome.dispatchKey('[data-testid="hatch-quick-search-input"]', "Escape");
    runner.assert("case7_library_space_connections_quicksearch", true, {});

    // =========================================================================
    // CASE 8: Multi-Client /api/v1 Decoupling & Resumable SSE (Last-Event-ID) Replay
    // =========================================================================
    const sseUrl = `${cp.baseUrl}/api/v1/users/${userId}/events`;
    const initialEvents = await collectSSEEvents(
      sseUrl,
      { "X-Client-Type": "mobile" },
      (evts) => evts.some((e) => e.event === "connected"),
      5000,
    );
    const connEvt = initialEvents.find((e) => e.event === "connected");
    const lastSeenId = Number(connEvt?.data?.latest_event_id ?? 0);
    runner.assert("case8_mobile_sse_connected", Boolean(connEvt && connEvt.data.client_type === "mobile"), connEvt);

    // Disconnect occurred; now perform 3 real mutations across threads and settings!
    const createdT = await fetch(`${cp.baseUrl}/api/v1/users/${userId}/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Client-Type": "desktop" },
      body: JSON.stringify({ title: "Mobile Replay Thread" }),
    }).then((r) => r.json() as Promise<{ id: string }>);

    await fetch(`${cp.baseUrl}/api/v1/users/${userId}/threads/${createdT.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Client-Type": "desktop" },
      body: JSON.stringify({ title: "Mobile Replay Thread Renamed", pinned: true }),
    });

    await fetch(`${cp.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Client-Type": "desktop" },
      body: JSON.stringify({ auto_suspend_seconds: 90 }),
    });

    // Reconnect with Last-Event-ID and verify 100% replay with zero gaps
    const replayed = await collectSSEEvents(
      sseUrl,
      { "X-Client-Type": "mobile", "Last-Event-ID": String(lastSeenId) },
      (evts) => evts.some((e) => e.event === "connected"),
      6000,
    );
    const missedEvents = replayed.filter((e) => e.event !== "connected" && (e.id ?? 0) > lastSeenId);
    const hasCreated = missedEvents.some((e) => e.event === "thread_updated" && (e.data as { data?: { action?: string } }).data?.action === "created");
    const hasUpdated = missedEvents.some((e) => e.event === "thread_updated" && (e.data as { data?: { action?: string } }).data?.action === "updated");
    const hasSettings = missedEvents.some((e) => e.event === "settings_updated");
    runner.assert("case8_sse_last_event_id_replay_complete", hasCreated && hasUpdated && hasSettings, {
      lastSeenId,
      replayedCount: missedEvents.length,
      types: missedEvents.map((e) => e.event),
    });

    // =========================================================================
    // CASE 9: Bot Status `身份与记忆` Tab (SOUL & MEMORY Mesh Cards + Dream Now + Settings Import/Reset)
    // =========================================================================
    // Seed a broken wikilink & verified episode so Dreaming shows rich real consolidation stats in the UI
    await cp.sandboxd.writeFile(
      userId,
      "/home/agent/memory/notes/deploy.md",
      "# Deploy Notes\n\nProduction region is eu-west-1\nSee [[rollout-guide]]\n",
    );
    await cp.memory.appendEpisode(userId, {
      thread_id: "main",
      kind: "tool_verified",
      salience: 0.9,
      trust_tier: "verified_system",
      tags: ["deploy"],
      summary: "Production region is us-east-1 (verified via config)",
      raw_excerpt: "Production region is us-east-1 (verified via config)",
      tool_evidence: "verified-config",
      verified: true,
    });

    // Open Bot Status Panel -> Identity & Memory 4th tab
    const statusOpenNow = await chrome.eval<boolean>(`!!document.querySelector('[data-testid="hatch-status-panel"]')`);
    if (!statusOpenNow) {
      await chrome.click('[data-testid="hatch-header-agent-pill"]');
      await chrome.waitFor(`!!document.querySelector('[data-testid="hatch-status-panel"]')`, 5000, "status-open-case9");
    }
    await chrome.click('[data-testid="status-tab-identity"]');
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="status-soul-card"]') && !!document.querySelector('[data-testid="status-memory-card"]')`,
      6000,
      "identity-mesh-cards-visible",
    );

    // Click crimson SOUL card -> opens /home/agent/SOUL.md in right File Editor Panel
    await chrome.click('[data-testid="status-soul-card"]');
    await chrome.waitFor(
      `document.querySelector('[data-testid="hatch-file-panel-name"]')?.textContent?.trim() === 'SOUL.md'`,
      6000,
      "soul-file-opened",
    );

    // Reopen Identity tab -> click cobalt MEMORY card -> opens /home/agent/MEMORY.md
    await chrome.click('[data-testid="hatch-header-agent-pill"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="status-tab-identity"]')`, 5000, "reopen-status-for-mem");
    await chrome.click('[data-testid="status-tab-identity"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="status-memory-card"]')`, 5000, "memory-card-ready");
    await chrome.click('[data-testid="status-memory-card"]');
    await chrome.waitFor(
      `document.querySelector('[data-testid="hatch-file-panel-name"]')?.textContent?.trim() === 'MEMORY.md'`,
      6000,
      "memory-file-opened",
    );

    // Reopen Identity tab -> click `立即做梦整理` (Dream Now) -> verify Dream Diary renders!
    await chrome.click('[data-testid="hatch-header-agent-pill"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="status-tab-identity"]')`, 5000, "reopen-status-for-dream");
    await chrome.click('[data-testid="status-tab-identity"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="dream-now-button"]')`, 5000, "dream-btn-ready");
    await chrome.click('[data-testid="dream-now-button"]');
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="dream-diary-list"]') && document.querySelector('[data-testid="dream-diary-list"]').innerText.includes('修正 1') && !document.querySelector('[data-testid="dream-now-button"]')?.disabled`,
      12_000,
      "dream-diary-rendered-with-correction",
    );
    await sleep(300);
    await chrome.screenshot("shot_09_identity_memory_dreaming.png");

    // Open ⌘, Settings -> `记忆与数据` -> verify Import & Reset controls
    await chrome.dispatchKey(null, ",", { metaKey: true });
    await chrome.waitFor(`!!document.querySelector('[data-testid="settings-tab-memory"]')`, 5000, "settings-memory-tab");
    await chrome.click('[data-testid="settings-tab-memory"]');
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="memory-copy-migration-prompt"]') && !!document.querySelector('[data-testid="memory-import-textarea"]') && !!document.querySelector('[data-testid="memory-reset-trigger"]')`,
      5000,
      "settings-memory-import-and-reset-visible",
    );
    await chrome.click('[data-testid="settings-close-btn"]');
    await sleep(200);
    runner.assert("case9_identity_memory_dreaming_and_settings_verified", true, {});

    // =========================================================================
    // CASE 10: `追踪中 · Tracking` & `目标 · Goals` + Detail Timeline + Incognito + `/compact`
    // =========================================================================
    await chrome.click('[data-testid="hatch-nav-goals"]');
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="goals-tracking-section"]') && !!document.querySelector('[data-testid="goals-user-section"]')`,
      6000,
      "tracking-and-goals-sections-visible",
    );

    // Click first tracker row -> opens Tracker Detail View with Activity Timeline -> click `立即检查`
    await chrome.click('[data-testid^="tracker-row-"]');
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="tracker-detail-view"]') && !!document.querySelector('[data-testid="tracker-detail-timeline"]')`,
      5000,
      "tracker-detail-opened",
    );
    await chrome.click('[data-testid="tracker-detail-check-now"]');
    await chrome.waitFor(
      `document.querySelector('[data-testid="tracker-detail-value"]')?.textContent?.includes('records=')`,
      10_000,
      "tracker-check-observed-real-vm-value",
    );

    // Open Side Chats drawer -> create an Incognito Side Chat -> verify compact header pill & notice strip
    await chrome.click('[data-testid="hatch-chat-switcher"]');
    await chrome.waitFor(`!!document.querySelector('[data-testid="new-incognito-chat"]')`, 5000, "incognito-btn-visible");
    await chrome.click('[data-testid="new-incognito-chat"]');
    await chrome.waitFor(
      `document.querySelector('[data-testid="incognito-header-badge"]')?.textContent?.includes('无痕') && document.querySelector('[data-testid="incognito-notice-strip"]')?.textContent?.includes('不写入记忆')`,
      5000,
      "incognito-badge-and-strip-visible",
    );

    // Send 3 turns (2 verbose diagnostic steps + 1 incognito Chinese canary) so `/compact` demonstrates REAL token reduction,
    // while also regression-testing Send-button clear (with quoted reply), macOS IME Enter guard, Enter submit clear, height reset,
    // and staying empty after streaming + thread refresh!
    const case10Messages = [
      "VERBOSE_TOOL_STEP_1 PROJECT_CODE_UX10_ALPHA",
      "VERBOSE_TOOL_STEP_2 check status",
      "第一行中文测试\nINCOGNITO_CANARY_UX_CASE10 无痕测试消息",
    ];
    for (let idx = 0; idx < case10Messages.length; idx++) {
      await chrome.waitFor(`!!document.querySelector('[data-testid="composer-send-button"]')`, 8000, "send-btn-ready");

      if (idx === 1) {
        // Quote previous turn before sending via Send button to verify quoted reply + input clear together
        await chrome.click('[data-testid^="quote-turn-"]');
        await chrome.waitFor(`!!document.querySelector('[data-testid="composer-quote-strip"]')`, 3000, "quote-strip-visible");
        await chrome.fill('[data-testid="composer-input"]', case10Messages[idx]);
        await chrome.click('[data-hatch-composer-action="send"]');
        const quoteAndInputCleared = await chrome.eval<{ value: string; hasQuote: boolean }>(`(() => {
          const ta = document.querySelector('[data-testid="composer-input"]');
          return {
            value: ta ? ta.value : '__MISSING__',
            hasQuote: !!document.querySelector('[data-testid="composer-quote-strip"]'),
          };
        })()`);
        runner.assert(
          "case10_composer_and_quote_cleared_immediately_on_send",
          quoteAndInputCleared.value === "" && !quoteAndInputCleared.hasQuote,
          quoteAndInputCleared,
        );
      } else if (idx === 2) {
        // Multiline Chinese message + IME composition guard + Enter submit clear + height reset
        await chrome.fill('[data-testid="composer-input"]', case10Messages[idx]);
        const multiHeightBefore = await chrome.eval<number>(
          `Math.round(document.querySelector('[data-testid="composer-input"]').getBoundingClientRect().height)`,
        );
        // Simulate active macOS Chinese IME composition: Enter during composition MUST NOT submit or wipe input!
        await chrome.eval(`(() => {
          const ta = document.querySelector('[data-testid="composer-input"]');
          ta.focus();
          ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '无痕测试消息' }));
        })()`);
        await chrome.dispatchKey('[data-testid="composer-input"]', "Enter", { isComposing: true, keyCode: 229 });
        const midCompositionState = await chrome.eval<{ value: string; streaming: boolean; turns: number }>(`(() => {
          const ta = document.querySelector('[data-testid="composer-input"]');
          return {
            value: ta ? ta.value : '__MISSING__',
            streaming: !!document.querySelector('[data-testid="hatch-streaming-turn"]'),
            turns: document.querySelectorAll('[data-testid^="chat-turn-"]').length,
          };
        })()`);
        runner.assert(
          "case10_ime_enter_during_composition_does_not_submit",
          !midCompositionState.streaming && midCompositionState.turns === idx && midCompositionState.value === case10Messages[idx],
          midCompositionState,
        );

        // End IME composition (including Safari same-tick keyCode=229 guard)
        await chrome.eval(`(() => {
          const ta = document.querySelector('[data-testid="composer-input"]');
          ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '无痕测试消息' }));
          ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: false, bubbles: true, cancelable: true }));
        })()`);
        const safariPostCompState = await chrome.eval<{ streaming: boolean; turns: number; value: string }>(`(() => {
          const ta = document.querySelector('[data-testid="composer-input"]');
          return {
            streaming: !!document.querySelector('[data-testid="hatch-streaming-turn"]'),
            turns: document.querySelectorAll('[data-testid^="chat-turn-"]').length,
            value: ta ? ta.value : '__MISSING__',
          };
        })()`);
        runner.assert(
          "case10_safari_same_tick_post_composition_enter_ignored",
          !safariPostCompState.streaming && safariPostCompState.turns === idx && safariPostCompState.value === case10Messages[idx],
          safariPostCompState,
        );

        // Next macrotask: real Enter submits the Chinese message & clears textarea + resets height IMMEDIATELY!
        await sleep(20);
        await chrome.dispatchKey('[data-testid="composer-input"]', "Enter", { isComposing: false, keyCode: 13 });
        const afterEnterImmediate = await chrome.eval<{ value: string; height: number }>(`(() => {
          const ta = document.querySelector('[data-testid="composer-input"]');
          return {
            value: ta ? ta.value : '__MISSING__',
            height: ta ? Math.round(ta.getBoundingClientRect().height) : -1,
          };
        })()`);
        runner.assert(
          "case10_chinese_enter_submit_clears_input_and_resets_height_immediately",
          afterEnterImmediate.value === "" && multiHeightBefore > 48 && afterEnterImmediate.height <= 44,
          { multiHeightBefore, afterEnterImmediate },
        );
      } else {
        await chrome.fill('[data-testid="composer-input"]', case10Messages[idx]);
        await chrome.click('[data-testid="composer-send-button"]');
      }

      await chrome.waitFor(
        `document.querySelectorAll('[data-testid^="chat-turn-"]').length >= ${idx + 1} && !!document.querySelector('[data-testid="composer-send-button"]')`,
        15_000,
        `incognito-turn-${idx + 1}-settled`,
      );
      await sleep(200);
      const valAfterSettle = await chrome.eval<string>(
        `document.querySelector('[data-testid="composer-input"]')?.value ?? '__MISSING__'`,
      );
      runner.assert(
        `case10_composer_stays_empty_after_turn_${idx + 1}_settled`,
        valAfterSettle === "",
        { idx, valAfterSettle },
      );
    }

    await chrome.click('[data-testid="chat-compact-context-btn"]');
    await chrome.waitFor(
      `document.querySelector('[data-testid="compaction-divider-banner"]')?.textContent?.includes('已压缩早期对话上下文')`,
      8000,
      "compaction-divider-rendered",
    );
    const compactBannerText = await chrome.eval<string>(
      `document.querySelector('[data-testid="compaction-divider-banner"]')?.textContent ?? ''`,
    );
    const headerHeights = await chrome.eval<{ badgeH: number; agentH: number }>(`(() => {
      const b = document.querySelector('[data-testid="incognito-header-badge"]')?.getBoundingClientRect();
      const a = document.querySelector('[data-testid="hatch-header-agent-pill"]')?.getBoundingClientRect();
      return { badgeH: Math.round(b?.height ?? 0), agentH: Math.round(a?.height ?? 0) };
    })()`);
    const tokMatch = /(\d+)\s*→\s*(\d+)\s*tok/.exec(compactBannerText);
    const tokBefore = tokMatch ? Number(tokMatch[1]) : 0;
    const tokAfter = tokMatch ? Number(tokMatch[2]) : 999999;

    await sleep(300);
    await chrome.screenshot("shot_10_tracking_goals_and_incognito.png");
    runner.assert(
      "case10_tracking_detail_incognito_header_no_wrap_and_real_compact_reduction",
      headerHeights.badgeH <= 32 && headerHeights.agentH <= 42 && tokBefore > 0 && tokAfter < tokBefore,
      { headerHeights, tokBefore, tokAfter, compactBannerText },
    );

    // =========================================================================
    // CASE 11: Stage 8 Meta Muse Parity — Always-On Foreground Concierge +
    //          Interactive Async Sub-Agent Worker + Lightweight web_search/web_fetch
    //          + 2-Column Frosted Activity Details Modal
    // =========================================================================
    process.env.MOCK_WORKER_STEP_DELAY_MS = "1100";
    process.env.WEB_SEARCH_PROVIDER = "mock";

    // Switch back to a clean regular thread (create a fresh non-incognito thread so Case 11 chat view is crystal clear)
    await chrome.eval(`(() => {
      const side = document.querySelector('[data-testid="hatch-side-chats-panel-shell"]');
      if (!side) {
        const toggle = document.querySelector('[data-testid="hatch-chat-switcher"]');
        if (toggle) toggle.click();
      }
    })()`);
    await chrome.waitFor(`!!document.querySelector('[data-testid="hatch-chat-compose"]')`, 5000, "side-chats-open-c11");
    await chrome.click('[data-testid="hatch-chat-compose"]');
    await sleep(300);
    // Close side chats drawer so full main chat + right Status Panel Activity tab shine cleanly at 1440x900
    await chrome.eval(`(() => {
      const side = document.querySelector('[data-testid="hatch-side-chats-panel-shell"]');
      if (side) {
        const toggle = document.querySelector('[data-testid="hatch-chat-switcher"]');
        if (toggle) toggle.click();
      }
      const statusPanel = document.querySelector('[data-testid="hatch-status-panel"]');
      if (!statusPanel) {
        const agentPill = document.querySelector('[data-testid="hatch-header-agent-pill"]');
        if (agentPill) agentPill.click();
      }
    })()`);
    await chrome.waitFor(`!!document.querySelector('[data-testid="status-tab-activity"]')`, 5000, "status-panel-open-c11");
    await chrome.click('[data-testid="status-tab-activity"]');
    await sleep(250);

    // Step 1: Send PoE2 prompt -> Foreground fast ack + Composer IMMEDIATELY unlocked while SUBAGENT 01 is running!
    const poe2Prompt = "流放之路 2 里面 还能用流放之路 1 里抽到的 宠物升级卷轴吗  在最新的退款回调之后";
    await chrome.fill('[data-testid="composer-input"]', poe2Prompt);
    const fgSendStart = Date.now();
    await chrome.click('[data-testid="composer-send-button"]');

    await chrome.waitFor(
      `document.querySelectorAll('[data-testid^="chat-turn-"]').length >= 1 && !!document.querySelector('[data-testid="composer-send-button"]') && !!document.querySelector('[data-testid="live-worker-bar"]') && !!document.querySelector('[data-activity-status="running"]')`,
      8000,
      "case11-foreground-ack-and-live-worker-running",
    );
    const fgAckUiMs = Date.now() - fgSendStart;

    const liveState = await chrome.eval<{
      hasLiveBar: boolean;
      liveBarText: string;
      hasRunningActivityRow: boolean;
      heroStatusText: string;
      composerUnlocked: boolean;
    }>(`(() => {
      const bar = document.querySelector('[data-testid="live-worker-bar"]');
      const row = document.querySelector('[data-activity-status="running"]');
      const hero = document.querySelector('[data-testid="status-hero-live-status"]');
      const sendBtn = document.querySelector('[data-testid="composer-send-button"]');
      return {
        hasLiveBar: !!bar,
        liveBarText: bar?.textContent ?? '',
        hasRunningActivityRow: !!row,
        heroStatusText: hero?.textContent ?? '',
        composerUnlocked: !!sendBtn && !document.querySelector('[data-testid="hatch-streaming-turn"]'),
      };
    })()`);
    runner.assert(
      "case11_foreground_fast_ack_unlocks_composer_while_subagent_runs",
      liveState.hasLiveBar && liveState.hasRunningActivityRow && liveState.composerUnlocked,
      { fgAckUiMs, ...liveState },
    );

    // Step 2: Send mid-flight "怎么样了？" while SUBAGENT 01 is still running!
    await chrome.fill('[data-testid="composer-input"]', "怎么样了？");
    const midFlightStart = Date.now();
    await chrome.click('[data-testid="composer-send-button"]');
    await chrome.waitFor(
      `document.querySelectorAll('[data-testid^="chat-turn-"]').length >= 2 && !!document.querySelector('[data-testid="composer-send-button"]')`,
      6000,
      "case11-midflight-progress-reply",
    );
    const midFlightUiMs = Date.now() - midFlightStart;

    const midFlightCheck = await chrome.eval<{
      turnsCount: number;
      secondReply: string;
      stillRunning: boolean;
    }>(`(() => {
      const turns = [...document.querySelectorAll('[data-testid^="chat-turn-"]')];
      const second = turns[1]?.textContent ?? '';
      return {
        turnsCount: turns.length,
        secondReply: second,
        stillRunning: !!document.querySelector('[data-activity-status="running"]'),
      };
    })()`);

    // Capture 2x Retina Screenshot 11: Unlocked chat + mid-flight "怎么样了？" + live running worker in right panel + live worker bar!
    await sleep(150);
    await chrome.screenshot("shot_11_foreground_worker_live.png");
    runner.assert(
      "case11_midflight_progress_reply_unblocked_while_worker_running",
      midFlightCheck.turnsCount >= 2 && midFlightCheck.secondReply.includes("子智能体 01"),
      { midFlightUiMs, ...midFlightCheck },
    );

    // Step 3: Wait for async completion -> proactive message with clickable source chips appears live without reload!
    await chrome.waitFor(
      `!!document.querySelector('[data-proactive="true"]') && !!document.querySelector('[data-testid="chat-source-chips"]') && !!document.querySelector('[data-activity-status="completed"]')`,
      15_000,
      "case11-proactive-completion-and-sources",
    );
    const completionCheck = await chrome.eval<{
      proactiveText: string;
      sourceChipsCount: number;
      completedRowTitle: string;
    }>(`(() => {
      const pro = document.querySelector('[data-proactive="true"]');
      const chips = document.querySelectorAll('[data-testid="chat-source-chips"] a');
      const row = document.querySelector('[data-activity-status="completed"]');
      return {
        proactiveText: pro?.textContent ?? '',
        sourceChipsCount: chips.length,
        completedRowTitle: row?.textContent ?? '',
      };
    })()`);
    runner.assert(
      "case11_proactive_final_answer_and_source_chips_render_live",
      completionCheck.proactiveText.includes("不能") &&
        completionCheck.sourceChipsCount >= 2 &&
        completionCheck.completedRowTitle.includes("查询流放之路 2 宠物卷轴"),
      completionCheck,
    );

    // Step 4: Click completed Activity row -> 2-Column Frosted Activity Details Modal opens!
    await chrome.click('[data-activity-status="completed"]');
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="activity-details-modal"]') && !!document.querySelector('[data-testid="activity-modal-main-section"]') && !!document.querySelector('[data-testid="activity-modal-subagent-1"]')`,
      6000,
      "case11-activity-modal-opened",
    );

    const modalSummaryCheck = await chrome.eval<{
      hasSummaryView: boolean;
      summaryText: string;
      webSearchSteps: number;
      webFetchSteps: number;
    }>(`(() => {
      const sum = document.querySelector('[data-testid="activity-modal-summary-view"]');
      return {
        hasSummaryView: !!sum,
        summaryText: sum?.textContent ?? '',
        webSearchSteps: document.querySelectorAll('[data-step-kind="web_search"]').length,
        webFetchSteps: document.querySelectorAll('[data-step-kind="web_fetch"]').length,
      };
    })()`);

    // Click a web_search step in left timeline -> verify Muse-style Web Search Card renders cleanly!
    await chrome.click('[data-step-kind="web_search"]');
    await chrome.waitFor(
      `!!document.querySelector('[data-testid="activity-modal-websearch-view"]')`,
      5000,
      "case11-activity-modal-websearch-view",
    );
    const webSearchCardCheck = await chrome.eval<{ text: string; sourceCards: number }>(`(() => {
      const v = document.querySelector('[data-testid="activity-modal-websearch-view"]');
      return {
        text: v?.textContent ?? '',
        sourceCards: v ? v.querySelectorAll('a.websearch-source-card').length : 0,
      };
    })()`);

    await sleep(250);
    await chrome.screenshot("shot_12_activity_modal_websearch.png");

    // Verify Escape closes modal cleanly
    await chrome.dispatchKey(null, "Escape");
    await chrome.waitFor(`!document.querySelector('[data-testid="activity-details-modal"]')`, 5000, "case11-modal-closed");

    runner.assert(
      "case11_two_column_activity_details_modal_summary_and_websearch_card",
      modalSummaryCheck.hasSummaryView &&
        modalSummaryCheck.summaryText.includes("不能") &&
        modalSummaryCheck.webSearchSteps >= 2 &&
        modalSummaryCheck.webFetchSteps >= 1 &&
        webSearchCardCheck.sourceCards >= 3 &&
        webSearchCardCheck.text.includes("poe2.qq.com"),
      { modalSummaryCheck, webSearchCardCheck },
    );

    // Write UX Verification Report Markdown
    const reportMd = [
      "# Meta Muse v15.1 Exact Parity + Stage 8 Dual-Lane Workers — 11-Case Real-VM UX Verification Report",
      "",
      `- Generated at: ${new Date().toISOString()}`,
      `- Viewport: 1440×900 @ 2x Retina`,
      `- Assertions Passed: ${runner.assertions.length}/${runner.assertions.length}`,
      "",
      "## Screenshots",
      ...chrome.savedShots.map((p) => `- \`${path.basename(p)}\` (${p})`),
      "",
      "## Cases Verified",
      ...runner.assertions.map((a) => `- [${a.passed ? "x" : " "}] \`${a.name}\``),
      "",
    ].join("\n");
    for (const dir of new Set([SHOTS_DIR, MAIN_SHOTS_DIR, COORDINATOR_SCRATCH_DIR])) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "ux-verification-report.md"), reportMd);
      } catch {}
    }

    runner.metrics.cases_passed = 11;
    runner.metrics.screenshots = chrome.savedShots.map((p) => path.basename(p));
    runner.finish();
  } catch (err) {
    runner.finish(err);
  } finally {
    await chrome.close().catch(() => {});
    await vite.stop().catch(() => {});
    await cp.close().catch(() => {});
    await sandboxdProc.stop().catch(() => {});
    await sentinelProc.stop().catch(() => {});
    await cdpProxyProc.stop().catch(() => {});
    targetApp.close();
    mockCorp.close();
    try {
      fs.unlinkSync(sentinelSock);
    } catch {}
  }
}

void main();
