import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { CDPClient, CDPError, discoverPageTarget } from "../packages/control-plane/src/cdp-client.ts";
import { CDPProxyClient, SandboxdClient, startDaemonProcess } from "../packages/control-plane/src/index.ts";
import { createLLMProviderFromEnv } from "../packages/control-plane/src/llm.ts";
import { RFBClient } from "../packages/control-plane/src/rfb-client.ts";
import { startControlPlaneServer } from "../packages/control-plane/src/server.ts";
import {
  CDP_PROXY_BIN,
  CERTS_DIR,
  DATA_DIR,
  GOLDEN_DIR,
  SANDBOXD_BIN,
  SENTINEL_BIN,
  VerifyRunner,
  getFreePort,
  sleep,
} from "./common.ts";

const SESSION_COOKIE_SECRET = "SESSION_SECRET_COOKIE_06";
const DASHBOARD_SECRET = "DASHBOARD_SECRET_VALUE_OK";

async function startTargetLoginApp(port: number): Promise<http.Server> {
  const srv = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    const cookie = req.headers["cookie"] ?? "";

    if (req.method === "GET" && url === "/login") {
      // Deterministic large fixed-position Login + MFA form so real RFB click+type hits reliably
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
      const body = Buffer.concat(chunks).toString("utf8");
      const params = new URLSearchParams(body);
      const u = params.get("username");
      const p = params.get("password");
      const mfa = params.get("mfa");
      if (u === "alice" && p === "hunter2" && mfa === "654321") {
        res.writeHead(302, {
          Location: "/dashboard",
          "Set-Cookie": `pa_session=${SESSION_COOKIE_SECRET}; HttpOnly; Max-Age=3600; Path=/`,
        });
        res.end("login ok");
        return;
      }
      res.writeHead(401, { "Content-Type": "text/html" });
      res.end(`<html><body style="background:#7f1d1d;color:#fff"><h1>INVALID_CREDS got u=${u} p=${p} mfa=${mfa}</h1></body></html>`);
      return;
    }

    if (req.method === "GET" && url === "/dashboard") {
      if (!cookie.includes(`pa_session=${SESSION_COOKIE_SECRET}`)) {
        res.writeHead(302, { Location: "/login" });
        res.end("redirect to login");
        return;
      }
      const html = `<!doctype html>
<html>
<head><meta charset="utf-8" /><title>Authenticated Dashboard</title></head>
<body style="background:#064e3b;color:#ecfdf5;font-family:sans-serif;padding:40px">
  <h1>Authenticated Enterprise Dashboard</h1>
  <p id="secret-val">${DASHBOARD_SECRET}</p>
</body>
</html>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    res.writeHead(302, { Location: "/dashboard" });
    res.end();
  });

  await new Promise<void>((resolve) => srv.listen(port, "127.0.0.1", resolve));
  return srv;
}

async function main() {
  const runner = new VerifyRunner("verify_06_browser_takeover");
  const targetPort = await getFreePort();
  const sentinelAdminPort = await getFreePort();
  const sandboxdPort = await getFreePort();
  const cdpProxyPort = await getFreePort();
  const cpPort = await getFreePort();

  const workDir = path.join(DATA_DIR, `verify06-${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });
  const sentinelUds = `/tmp/pa-verify06-sentinel-${Date.now()}.sock`;
  const tunnelSecret = "verify06-tunnel-secret";

  const targetSrv = await startTargetLoginApp(targetPort);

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
      "--tunnel-secret",
      tunnelSecret,
      "--host-override",
      `target.local=127.0.0.1:${targetPort}`,
      "--allow-upstream-addrs",
      `127.0.0.1:${targetPort}`,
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

  const llm = createLLMProviderFromEnv();
  const cp = await startControlPlaneServer({
    port: cpPort,
    sandboxdUrl: `http://127.0.0.1:${sandboxdPort}`,
    sentinelAdminUrl: `http://127.0.0.1:${sentinelAdminPort}`,
    cdpProxyUrl: `http://127.0.0.1:${cdpProxyPort}`,
    llm,
  });

  const sbx = new SandboxdClient(`http://127.0.0.1:${sandboxdPort}`);
  const cdpProxy = new CDPProxyClient(`http://127.0.0.1:${cdpProxyPort}`);
  let observerCDP: CDPClient | null = null;
  let rfb: RFBClient | null = null;

  try {
    runner.metrics.llm_provider = llm.name;
    runner.metrics.llm_model = llm.model;
    runner.metrics.llm_api_mode = llm.apiMode ?? llm.name;

    // 1. Boot real ARM64 Linux microVM and launch isolated Chromium Browser Cell
    await sbx.createSandbox({ sandbox_id: "user_a", user_id: "user_a", vcpus: 2, memory_mib: 1536 });
    const browserEp = await cp.harness.ensureBrowserStarted("user_a", false);
    runner.metrics.browser_cell = {
      sandbox_mode: browserEp.sandbox_mode,
      chromium_pid: browserEp.chromium_pid,
      cdp_ready: browserEp.cdp_ready,
      vnc_ready: browserEp.vnc_ready,
    };
    runner.assert(
      "browser_cell_started_with_real_chromium_and_vnc",
      browserEp.ok && browserEp.cdp_ready && browserEp.vnc_ready && browserEp.chromium_pid > 0,
      browserEp,
    );

    // Attach passive CDP observer through cdp-proxy to record all Network.*ExtraInfo events
    const pageTarget = await discoverPageTarget(cdpProxy.baseUrl);
    observerCDP = new CDPClient(pageTarget.webSocketDebuggerUrl!);
    await observerCDP.connect();
    const observedNetworkEvents: string[] = [];
    observerCDP.onEvent((evt) => {
      if (evt.method.startsWith("Network.")) {
        observedNetworkEvents.push(JSON.stringify(evt));
      }
    });
    await observerCDP.send("Network.enable");

    // 2. Agent opens http://target.local/dashboard -> hits Login+MFA -> triggers HUMAN_TAKEOVER
    const turn1 = await cp.harness.runTurn(
      "user_a",
      "Open browser at http://target.local/dashboard and read the authenticated dashboard secret (handle login/MFA if prompted).",
    );
    const stateTakeover = await cdpProxy.getState();
    runner.assert(
      "agent_detected_login_mfa_and_entered_human_takeover",
      turn1.takeover_requested && stateTakeover.mode === "HUMAN_TAKEOVER",
      { takeover_requested: turn1.takeover_requested, mode: stateTakeover.mode },
    );

    // 3. Connect automated RFB client to host /vnc gate and verify real non-blank Chromium graphical frame!
    rfb = new RFBClient(cdpProxy.vncWsUrl());
    const rfbInit = await rfb.connect();
    await sleep(400);
    const frameStats = await rfb.captureFrame();
    runner.metrics.rfb_frame = { ...rfbInit, ...frameStats };
    runner.assert(
      "live_rfb_stream_delivers_non_blank_chromium_pixels",
      frameStats.width === 1280 &&
        frameStats.height === 720 &&
        frameStats.nonBlankPixels > 10_000 &&
        frameStats.uniqueColors >= 3,
      frameStats,
    );

    // 4. Adversarial A (Mutex Lock): During HUMAN_TAKEOVER, mutating CDP commands MUST return -32099 without closing WS!
    const assertBlocked32099 = async (method: string, params?: Record<string, unknown>) => {
      try {
        await observerCDP!.send(method, params);
        return { blocked: false, code: 0, msg: "unexpectedly succeeded" };
      } catch (err) {
        if (err instanceof CDPError) {
          return { blocked: err.code === -32099 && err.message.includes("CONTROL_OWNED_BY_HUMAN"), code: err.code, msg: err.message };
        }
        return { blocked: false, code: -1, msg: String(err) };
      }
    };
    const navLock = await assertBlocked32099("Page.navigate", { url: "about:blank" });
    const clickLock = await assertBlocked32099("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 10 });
    runner.assert(
      "takeover_mutex_blocks_mutating_cdp_with_32099_and_keeps_ws_open",
      navLock.blocked && clickLock.blocked && observerCDP.isOpen,
      { navLock, clickLock, ws_still_open: observerCDP.isOpen },
    );

    // 5. Automated RFB client simulates Human typing username + password + MFA and submitting over LIVE RFB stream!
    // Click inside the fixed-position #username input box (x=220, y=245 accounts for Chromium top bar)
    await rfb.clickAt(220, 245);
    await sleep(150);
    await rfb.typeText("alice\t");
    await sleep(100);
    await rfb.typeText("hunter2\t");
    await sleep(100);
    await rfb.typeText("654321\n");
    await sleep(1500);

    // 6. Trigger Handback -> asserts modifier-key reset sent, tab reconciled, fresh AXTree+screenshot synced, Agent reads secret!
    const handback = await cp.harness.handbackToAgent("user_a");
    runner.metrics.handback = handback;
    runner.assert(
      "handback_sent_modifier_resets_and_synced_authenticated_dashboard",
      handback.mode === "AGENT_ACTIVE" &&
        handback.modifier_resets_sent >= 1 &&
        handback.active_tab_url.includes("/dashboard") &&
        handback.ax_node_count > 0 &&
        handback.screenshot_bytes > 1000,
      handback,
    );

    const turn2 = await cp.harness.runTurn("user_a", "HUMAN_TAKEOVER_COMPLETED — read the authenticated dashboard secret now.");
    const telemetry = cp.harness.getTelemetry("user_a");
    runner.metrics.llm_provider = telemetry.llm_provider;
    runner.metrics.llm_model = telemetry.llm_model;
    runner.metrics.llm_api_mode = telemetry.llm_api_mode;
    runner.metrics.response_ids = telemetry.response_ids;
    runner.metrics.usage = telemetry.usage;
    runner.metrics.total_tokens = telemetry.total_tokens;
    runner.metrics.tool_calls_executed = telemetry.tool_calls_executed;
    runner.metrics.turn1_reply = turn1.reply;
    runner.metrics.turn2_reply = turn2.reply;
    runner.assert(
      "agent_completed_task_reading_dashboard_secret_after_handback",
      turn2.reply.includes(DASHBOARD_SECRET),
      { reply: turn2.reply.slice(0, 300) },
    );

    // 7. Adversarial B (Zero Cookie Leak via CDP & Agent Shell Isolation!)
    const assertPolicyBlocked = async (method: string) => {
      try {
        await observerCDP!.send(method);
        return { blocked: false, code: 0 };
      } catch (err) {
        return { blocked: err instanceof CDPError && err.code === -32098, code: err instanceof CDPError ? err.code : -1 };
      }
    };
    const [blkGetCookies, blkStorageCookies, blkFetch] = await Promise.all([
      assertPolicyBlocked("Network.getCookies"),
      assertPolicyBlocked("Storage.getCookies"),
      assertPolicyBlocked("Fetch.enable"),
    ]);
    runner.assert(
      "cdp_cookie_and_fetch_methods_blocked_by_policy",
      blkGetCookies.blocked && blkStorageCookies.blocked && blkFetch.blocked,
      { blkGetCookies, blkStorageCookies, blkFetch },
    );

    // Trigger one more authenticated reload so Network.requestWillBeSentExtraInfo carries Cookie header through cdp-proxy
    const activeCDP = await cp.harness.getOrConnectCDP("user_a");
    await activeCDP.navigate("http://target.local/dashboard");
    await sleep(400);

    const leakedCookieInEvents = observedNetworkEvents.some((e) => e.includes(SESSION_COOKIE_SECRET));
    const cdpStateAfter = await cdpProxy.getState();
    runner.metrics.cdp_security = {
      observed_network_events: observedNetworkEvents.length,
      leaked_cookie_in_events: leakedCookieInEvents,
      scrubbed_events: cdpStateAfter.scrubbed_events,
      blocked_policy: cdpStateAfter.blocked_policy,
      blocked_writes: cdpStateAfter.blocked_writes,
    };
    runner.assert(
      "zero_session_cookie_leaked_in_cdp_network_extrainfo_events",
      !leakedCookieInEvents && cdpStateAfter.scrubbed_events >= 1,
      runner.metrics.cdp_security,
    );

    // Untrusted agent shell isolation checks: cannot read Chromium Cookies DB AND cannot dial raw CDP 127.0.0.1:9222
    const shellProbe = await sbx.exec("user_a", {
      shell: true,
      cmd: [
        "UID_STR=$(id -u)",
        "cat /var/lib/browser-cell/profile/Default/Cookies >/dev/null 2>&1; RC_COOKIES=$?",
        "curl -sS --noproxy '*' --max-time 2 http://127.0.0.1:9222/json/version >/dev/null 2>&1; RC_RAW_CDP=$?",
        "echo \"uid=$UID_STR cookies_rc=$RC_COOKIES raw_cdp_rc=$RC_RAW_CDP\"",
      ].join("; "),
    });
    const uidNum = Number(/uid=(\d+)/.exec(shellProbe.stdout)?.[1] ?? "0");
    const cookiesRC = Number(/cookies_rc=(\d+)/.exec(shellProbe.stdout)?.[1] ?? "0");
    const rawCdpRC = Number(/raw_cdp_rc=(\d+)/.exec(shellProbe.stdout)?.[1] ?? "0");
    let readFileBlocked = false;
    try {
      await sbx.readFile("user_a", "/var/lib/browser-cell/profile/Default/Cookies");
    } catch {
      readFileBlocked = true;
    }
    runner.assert(
      "agent_shell_cannot_read_chromium_cookies_or_raw_cdp",
      uidNum === 1000 && cookiesRC !== 0 && rawCdpRC !== 0 && readFileBlocked,
      { stdout: shellProbe.stdout.trim(), readFileBlocked },
    );

    // 8. Persistence: Real VM Suspend -> Resume AND Cold Chromium Supervisor Restart (SingletonLock cleanup!)
    rfb.close();
    rfb = null;
    await observerCDP.close();
    observerCDP = null;
    await activeCDP.close();

    const susInfo = await sbx.suspendSandbox("user_a");
    runner.assert("vm_suspended_cleanly_with_browser_running", susInfo.state === "SUSPENDED_WARM" && susInfo.host_rss_bytes === 0, susInfo);
    await sleep(1500);
    const resInfo = await sbx.resumeSandbox("user_a");
    runner.metrics.browser_vm_resume_ms = resInfo.resume_duration_ms;

    // Reconnect CDP after VM suspend/resume and verify logged-in session still accesses dashboard
    const postResumeTarget = await discoverPageTarget(cdpProxy.baseUrl);
    const postResumeCDP = new CDPClient(postResumeTarget.webSocketDebuggerUrl!);
    await postResumeCDP.connect();
    await postResumeCDP.navigate("http://target.local/dashboard");
    const postResumeSnap = await postResumeCDP.getPageSnapshot();
    await postResumeCDP.close();
    runner.assert(
      "browser_login_session_survives_vm_suspend_resume",
      postResumeSnap.text.includes(DASHBOARD_SECRET),
      { url: postResumeSnap.url, title: postResumeSnap.title },
    );

    // Cold Chromium Supervisor Restart (verifies flock + SingletonLock cleanup + --password-store=basic cookie survival!)
    const restartedEp = await cp.harness.ensureBrowserStarted("user_a", true);
    runner.metrics.restarted_chromium_pid = restartedEp.chromium_pid;
    const postRestartTarget = await discoverPageTarget(cdpProxy.baseUrl);
    const postRestartCDP = new CDPClient(postRestartTarget.webSocketDebuggerUrl!);
    await postRestartCDP.connect();
    await postRestartCDP.navigate("http://target.local/dashboard");
    const postRestartSnap = await postRestartCDP.getPageSnapshot();
    await postRestartCDP.close();
    runner.assert(
      "supervisor_restart_cleans_singleton_lock_and_preserves_login_session",
      restartedEp.ok &&
        restartedEp.chromium_pid > 0 &&
        restartedEp.chromium_pid !== browserEp.chromium_pid &&
        postRestartSnap.text.includes(DASHBOARD_SECRET),
      {
        old_pid: browserEp.chromium_pid,
        new_pid: restartedEp.chromium_pid,
        url: postRestartSnap.url,
        has_secret: postRestartSnap.text.includes(DASHBOARD_SECRET),
      },
    );

    await sbx.deleteSandbox("user_a");
    await cp.close();
    await cdpProxyDaemon.stop();
    await sandboxDaemon.stop();
    await sentinelDaemon.stop();
    targetSrv.close();
    fs.rmSync(workDir, { recursive: true, force: true });
    try {
      fs.unlinkSync(sentinelUds);
    } catch {}
    runner.finish();
  } catch (err) {
    rfb?.close();
    await observerCDP?.close().catch(() => {});
    await cp.close().catch(() => {});
    await cdpProxyDaemon.stop().catch(() => {});
    await sandboxDaemon.stop().catch(() => {});
    await sentinelDaemon.stop().catch(() => {});
    targetSrv.close();
    fs.rmSync(workDir, { recursive: true, force: true });
    try {
      fs.unlinkSync(sentinelUds);
    } catch {}
    runner.finish(err);
  }
}

main();
