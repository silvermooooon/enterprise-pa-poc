import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  CDPProxyClient,
  SandboxdClient,
  startDaemonProcess,
} from "../packages/control-plane/src/index.ts";
import { MockLLMProvider, OpenAICompatibleProvider } from "../packages/control-plane/src/llm.ts";
import { startControlPlaneServer } from "../packages/control-plane/src/server.ts";
import { sanitizeSearchUrl, webFetch } from "../packages/control-plane/src/webfetch.ts";
import type { ActivityRunWithSubagents, SubAgentWorker } from "../packages/control-plane/src/workers.ts";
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

async function jsonReq<T>(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; data: T }> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers as Record<string, string> | undefined),
    },
  });
  const text = await res.text();
  return { status: res.status, data: (text ? JSON.parse(text) : {}) as T };
}

interface CapturedSSE {
  event: string;
  data: Record<string, unknown>;
}

function connectSSE(url: string): { events: CapturedSSE[]; close: () => void } {
  const events: CapturedSSE[] = [];
  const ac = new AbortController();

  void (async () => {
    try {
      const res = await fetch(url, {
        headers: { Accept: "text/event-stream" },
        signal: ac.signal,
      });
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const blocks = buf.split(/\r?\n\r?\n/);
        buf = blocks.pop() ?? "";
        for (const block of blocks) {
          if (!block.trim()) continue;
          let evtName = "message";
          const dataLines: string[] = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("event:")) evtName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            try {
              const parsed = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
              events.push({ event: evtName, data: parsed });
            } catch {}
          }
        }
      }
    } catch {}
  })();

  return {
    events,
    close: () => ac.abort(),
  };
}

async function main() {
  const runner = new VerifyRunner("verify_09_foreground_workers_websearch");
  process.env.MOCK_WORKER_STEP_DELAY_MS = "500";

  const sandboxdPort = await getFreePort();
  const sentinelAdminPort = await getFreePort();
  const cdpProxyPort = await getFreePort();
  const controlPlanePort = await getFreePort();
  const fallbackWebPort = await getFreePort();

  // Lightweight local web page served via sentinel-proxy --route for real Chromium Browser Fallback verification
  const fallbackWebSrv = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      "<!doctype html><html><head><title>BrowserFallbackPage</title></head><body><h1>BROWSER_FALLBACK_CONTENT_OK</h1><p>Verified background Cloud Browser fallback.</p></body></html>",
    );
  });
  await new Promise<void>((resolve) => fallbackWebSrv.listen(fallbackWebPort, "127.0.0.1", () => resolve()));

  const runId = `v09_${Date.now()}`;
  const workDir = path.join(DATA_DIR, "verify-runs", runId);
  fs.mkdirSync(workDir, { recursive: true });
  const sentinelSock = `/tmp/pa-${runId}-sentinel.sock`;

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
      "verify09-secret",
      "--host-override",
      `fallback.local=127.0.0.1:${fallbackWebPort}`,
      "--allow-upstream-addrs",
      `127.0.0.1:${fallbackWebPort}`,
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
      "verify09-secret",
      "--max-active-vms",
      "2",
      "--max-active-ram-mib",
      "2048",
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

  let sseSub: { events: CapturedSSE[]; close: () => void } | null = null;
  let cp: Awaited<ReturnType<typeof startControlPlaneServer>> | null = null;

  try {
    const sbx = new SandboxdClient(`http://127.0.0.1:${sandboxdPort}`);
    const cdp = new CDPProxyClient(`http://127.0.0.1:${cdpProxyPort}`);
    const mockLlm = new MockLLMProvider({ nativeWebSearchEnabled: true });

    cp = await startControlPlaneServer({
      port: controlPlanePort,
      sandboxdUrl: `http://127.0.0.1:${sandboxdPort}`,
      sentinelAdminUrl: `http://127.0.0.1:${sentinelAdminPort}`,
      cdpProxyUrl: `http://127.0.0.1:${cdpProxyPort}`,
      scheduleStorePath: path.join(workDir, "schedules.json"),
      workerStorePath: path.join(workDir, "workers-activities.json"),
      defaultIdleSuspendMs: 0,
      llm: mockLlm,
    });

    const userId = "user_a";
    sseSub = connectSSE(`${cp.baseUrl}/api/v1/users/${userId}/events`);
    await sleep(150);

    // =========================================================================
    // 1. Lazy MicroVM Boot: UI Mount endpoints (/spaces, /files, /memory/overview)
    //    AND Pure Chat succeed with ZERO sandboxd boot calls! (Major #1)
    // =========================================================================
    const coldSpaces = await jsonReq<{ spaces: unknown[]; vm_cold?: boolean }>(
      `${cp.baseUrl}/api/v1/users/${userId}/spaces`,
    );
    const coldFiles = await jsonReq<{ entries: unknown[]; vm_cold?: boolean }>(
      `${cp.baseUrl}/api/v1/users/${userId}/files?path=/home/agent/workspace`,
    );
    const coldMemOv = await jsonReq<{ vm_cold?: boolean; memory_md?: unknown }>(
      `${cp.baseUrl}/api/v1/users/${userId}/memory/overview?thread_id=main`,
    );
    const sandboxesAfterUiMount = await sbx.listSandboxes();
    runner.assert(
      "lazy_vm_boot_ui_mount_endpoints_zero_sandboxes",
      coldSpaces.status === 200 &&
        coldSpaces.data.vm_cold === true &&
        coldFiles.status === 200 &&
        coldFiles.data.vm_cold === true &&
        coldMemOv.status === 200 &&
        coldMemOv.data.vm_cold === true &&
        sandboxesAfterUiMount.sandboxes.length === 0,
      {
        spacesCold: coldSpaces.data.vm_cold,
        filesCold: coldFiles.data.vm_cold,
        memCold: coldMemOv.data.vm_cold,
        sandboxes: sandboxesAfterUiMount.sandboxes.length,
      },
    );

    const pingStart = Date.now();
    const pingRes = await jsonReq<{ reply: string; steps: unknown[] }>(
      `${cp.baseUrl}/api/v1/users/${userId}/threads/main/chat`,
      {
        method: "POST",
        body: JSON.stringify({ prompt: "PURE_CHAT_PING 你好吗" }),
      },
    );
    const pingMs = Date.now() - pingStart;
    const sandboxesAfterPing = await sbx.listSandboxes();
    runner.assert(
      "lazy_vm_boot_pure_chat_zero_sandboxes",
      pingRes.status === 200 &&
        pingMs < 1500 &&
        pingRes.data.reply.length > 0 &&
        sandboxesAfterPing.sandboxes.length === 0,
      { pingMs, sandboxes: sandboxesAfterPing.sandboxes.length, reply: pingRes.data.reply },
    );

    // =========================================================================
    // 2. SSRF-Hardened web_fetch + utm_source Stripping (Minor #2)
    // =========================================================================
    const wfRes = await webFetch({
      url: "https://poe2.qq.com/webplat/info/news_version3/61550/61917/61918/m22869/202612/994289.shtml?utm_source=openai",
      defaultMode: "mock",
    });
    const cleanedUtm = sanitizeSearchUrl("https://poe2.qq.com/news/994289.shtml?utm_source=openai&utm_medium=referral&id=42");
    runner.assert(
      "web_fetch_and_utm_sanitization",
      wfRes.ok &&
        wfRes.domain === "poe2.qq.com" &&
        !wfRes.final_url.includes("utm_source") &&
        wfRes.title.includes("流放之路") &&
        wfRes.total_lines > 5 &&
        cleanedUtm === "https://poe2.qq.com/news/994289.shtml?id=42",
      { domain: wfRes.domain, final_url: wfRes.final_url, cleanedUtm },
    );

    const ssrfTargets = [
      "http://127.0.0.1:18081/admin",
      "http://169.254.169.254/latest/meta-data/",
      "http://localhost:18090",
      "http://10.0.0.1/internal",
      "http://172.16.0.1/secret",
      "http://192.168.1.1/router",
      "http://[::1]:8080/",
      "http://[::ffff:0:127.0.0.1]/",
      "http://[64:ff9b::127.0.0.1]/",
      "http://[64:ff9b:1::1]/",
      "http://[2001::1]/",
      "http://[2002:7f00:1::1]/",
      "http://[100::1]/",
      "http://[2001:db8::1]/",
      "file:///etc/passwd",
    ];
    const ssrfResults = await Promise.all(
      ssrfTargets.map(async (u) => {
        const r = await webFetch({ url: u, defaultMode: "mock" });
        return { url: u, ok: r.ok, error_code: r.error_code, error: r.error };
      }),
    );
    runner.assert(
      "web_fetch_ssrf_defense_blocks_all_private_ipv4_ipv6_nat64_and_non_http",
      ssrfResults.every(
        (r) => !r.ok && (r.error_code === "SSRF_BLOCKED" || r.error_code === "INVALID_URL"),
      ),
      ssrfResults,
    );

    // =========================================================================
    // 3. OpenAI Responses API Built-in { type: "web_search" } Protocol Verification
    //    & Runtime Settings Propagation (PATCH /api/v1/settings) (Major #2)
    // =========================================================================
    const mockOpenAiPort = await getFreePort();
    const captured: { payload: Record<string, unknown> | null } = { payload: null };
    const mockOpenAiSrv = http.createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/v1/responses") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        captured.payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "resp_native_ws_test_1",
            output: [
              {
                type: "web_search_call",
                id: "ws_call_01",
                status: "completed",
                action: {
                  type: "search",
                  query: "流放之路2 宠物升级卷轴 退款回调 官方公告",
                  sources: [
                    {
                      title: "《流放之路：降临》官方公告",
                      url: "https://poe2.qq.com/news/994289.shtml?utm_source=openai",
                    },
                    {
                      title: "踩蘑菇实测解读",
                      url: "https://www.caimogu.cc/post/2535853.html?utm_source=openai",
                    },
                  ],
                },
              },
              {
                type: "message",
                role: "assistant",
                content: [
                  {
                    type: "output_text",
                    text: "根据 [官网公告](https://poe2.qq.com/news/994289.shtml?utm_source=openai) 与 [社区帖](https://www.caimogu.cc/post/2535853.html?ref=1&utm_source=openai)，流放之路1宠物升级卷轴不能在流放之路2中使用。",
                    annotations: [
                      {
                        type: "url_citation",
                        url: "https://poe2.qq.com/news/994289.shtml?utm_source=openai",
                        title: "《流放之路：降临》官方公告",
                        start_index: 0,
                        end_index: 70,
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockOpenAiSrv.listen(mockOpenAiPort, "127.0.0.1", () => resolve()));

    try {
      // Switch runtime Settings Mock -> OpenAI Responses -> verify web_search_mode === 'openai_responses_native'
      const setOpenAiResp = await jsonReq<{ web_search_mode: string; provider: string; api_mode: string }>(
        `${cp.baseUrl}/api/v1/settings`,
        {
          method: "PATCH",
          body: JSON.stringify({
            provider: "openai",
            model: "gpt-6-luna",
            api_mode: "responses",
            base_url: `http://127.0.0.1:${mockOpenAiPort}/v1`,
            api_key: "sk-test-native-websearch",
          }),
        },
      );
      const ovRespMode = await jsonReq<{ web_search_mode: string }>(`${cp.baseUrl}/api/v1/overview?user_id=${userId}`);

      // Invoke OpenAICompatibleProvider directly with enableNativeWebSearch: true
      const nativeProvider = new OpenAICompatibleProvider({
        apiKey: "sk-test-native-websearch",
        baseUrl: `http://127.0.0.1:${mockOpenAiPort}/v1`,
        model: "gpt-6-luna",
        apiMode: "responses",
      });
      const nativeRes = await nativeProvider.complete(
        [{ role: "user", content: "流放之路2 宠物升级卷轴 退款回调" }],
        [],
        { enableNativeWebSearch: true, reasoningEffort: "medium" },
      );

      // Switch runtime Settings to Chat Completions -> verify web_search_mode === 'browser_fallback'
      const setChatResp = await jsonReq<{ web_search_mode: string; api_mode: string }>(
        `${cp.baseUrl}/api/v1/settings`,
        {
          method: "PATCH",
          body: JSON.stringify({
            provider: "openai",
            model: "gpt-4o-mini",
            api_mode: "chat",
          }),
        },
      );

      // Restore MockLLMProvider cleanly
      await jsonReq(`${cp.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        body: JSON.stringify({ provider: "mock" }),
      });

      const sentTools = (captured.payload?.tools as Array<{ type?: string }> | undefined) ?? [];
      const sentInclude = (captured.payload?.include as string[] | undefined) ?? [];
      runner.assert(
        "openai_responses_native_web_search_protocol_and_runtime_settings_mode",
        setOpenAiResp.data.web_search_mode === "openai_responses_native" &&
          ovRespMode.data.web_search_mode === "openai_responses_native" &&
          setChatResp.data.web_search_mode === "browser_fallback" &&
          sentTools.some((t) => t.type === "web_search") &&
          sentInclude.includes("web_search_call.action.sources") &&
          (nativeRes.native_web_search_calls?.length ?? 0) === 1 &&
          nativeRes.native_web_search_calls![0].sources.length === 2 &&
          nativeRes.native_web_search_calls![0].sources.every((s) => !s.url.includes("utm_source")) &&
          (nativeRes.citations?.length ?? 0) === 1 &&
          nativeRes.citations![0].url === "https://poe2.qq.com/news/994289.shtml" &&
          !nativeRes.content.includes("utm_source") &&
          nativeRes.content.includes("[官网公告](https://poe2.qq.com/news/994289.shtml)") &&
          nativeRes.content.includes("[社区帖](https://www.caimogu.cc/post/2535853.html?ref=1)") &&
          !(nativeRes.citations![0].snippet ?? "").includes("utm_source"),
        {
          responsesMode: setOpenAiResp.data.web_search_mode,
          chatMode: setChatResp.data.web_search_mode,
          sentTools,
          sentInclude,
          nativeCalls: nativeRes.native_web_search_calls?.length,
          citations: nativeRes.citations,
          sanitizedContent: nativeRes.content,
        },
      );
    } finally {
      await new Promise<void>((resolve) => mockOpenAiSrv.close(() => resolve()));
    }

    // Re-attach configurable mockLlm instance for remainder of test
    cp.harness.setLLMProvider(mockLlm);

    // =========================================================================
    // 4. Fast Foreground Ack (<1.5s) + Async Native-WebSearch Worker + Concurrent "怎么样了？"
    // =========================================================================
    const poePrompt = "流放之路 2 里面 还能用流放之路 1 里抽到的 宠物升级卷轴吗  在最新的退款回调之后";
    const ackStart = Date.now();
    const ackRes = await jsonReq<{
      reply: string;
      turn: { activity_id?: string; worker_id?: string };
    }>(`${cp.baseUrl}/api/v1/users/${userId}/threads/main/chat`, {
      method: "POST",
      body: JSON.stringify({ prompt: poePrompt }),
    });
    const ackMs = Date.now() - ackStart;
    const worker1Id = ackRes.data.turn.worker_id ?? "";
    const activity1Id = ackRes.data.turn.activity_id ?? "";

    const workersWhileRunning = await jsonReq<{ workers: SubAgentWorker[] }>(
      `${cp.baseUrl}/api/v1/users/${userId}/workers?status=running`,
    );
    runner.assert(
      "foreground_fast_ack_and_async_worker_running",
      ackRes.status === 200 &&
        ackMs < 1500 &&
        Boolean(worker1Id && activity1Id) &&
        workersWhileRunning.data.workers.some((w) => w.id === worker1Id && w.status === "running"),
      { ackMs, worker1Id, activity1Id, reply: ackRes.data.reply },
    );

    const progressStart = Date.now();
    const progressRes = await jsonReq<{ reply: string }>(
      `${cp.baseUrl}/api/v1/users/${userId}/threads/main/chat`,
      {
        method: "POST",
        body: JSON.stringify({ prompt: "怎么样了？" }),
      },
    );
    const progressMs = Date.now() - progressStart;
    runner.assert(
      "concurrent_midflight_progress_query_unblocked",
      progressRes.status === 200 &&
        progressMs < 1500 &&
        progressRes.data.reply.includes("子智能体 01"),
      { progressMs, reply: progressRes.data.reply },
    );

    // =========================================================================
    // 5. Multi-Tenant IDOR Isolation (User B -> HTTP 403 on User A's worker & activity)
    // =========================================================================
    const idorGetWorker = await jsonReq(
      `${cp.baseUrl}/api/v1/users/user_b/workers/${encodeURIComponent(worker1Id)}`,
    );
    const idorSteerWorker = await jsonReq(
      `${cp.baseUrl}/api/v1/users/user_b/workers/${encodeURIComponent(worker1Id)}/steer`,
      { method: "POST", body: JSON.stringify({ instruction: "hijack" }) },
    );
    const idorStopWorker = await jsonReq(
      `${cp.baseUrl}/api/v1/users/user_b/workers/${encodeURIComponent(worker1Id)}/stop`,
      { method: "POST", body: JSON.stringify({ reason: "hijack" }) },
    );
    const idorGetActivity = await jsonReq(
      `${cp.baseUrl}/api/v1/users/user_b/activities/${encodeURIComponent(activity1Id)}`,
    );
    runner.assert(
      "multi_tenant_idor_workers_and_activities_return_403",
      idorGetWorker.status === 403 &&
        idorSteerWorker.status === 403 &&
        idorStopWorker.status === 403 &&
        idorGetActivity.status === 403,
      {
        getWorker: idorGetWorker.status,
        steer: idorSteerWorker.status,
        stop: idorStopWorker.status,
        getActivity: idorGetActivity.status,
      },
    );

    // =========================================================================
    // 6. Wait for Worker 1 Completion -> EventInbox Serialized Synthesis, Zero VM & Zero Chromium!
    // =========================================================================
    let act1Final: ActivityRunWithSubagents | null = null;
    for (let i = 0; i < 40; i++) {
      const check = await jsonReq<ActivityRunWithSubagents>(
        `${cp.baseUrl}/api/v1/users/${userId}/activities/${encodeURIComponent(activity1Id)}`,
      );
      if (check.data.status === "completed") {
        act1Final = check.data;
        break;
      }
      await sleep(200);
    }
    await sleep(150);

    const msgsAfterDone = await jsonReq<{
      turns: Array<{ id: string; proactive?: boolean; worker_id?: string; reply: string; sources?: Array<{ url: string }> }>;
      messages: Array<{ role: string; tool_calls?: unknown[]; tool_call_id?: string }>;
    }>(`${cp.baseUrl}/api/v1/users/${userId}/threads/main/messages`);
    const proactiveTurn = msgsAfterDone.data.turns.find(
      (t) => t.proactive === true && t.worker_id === worker1Id,
    );
    const inboxAfterDone = await jsonReq<{ events: Array<{ source: string; status: string }> }>(
      `${cp.baseUrl}/api/v1/users/${userId}/inbox`,
    );
    let interleavedViolation = false;
    const histMsgs = msgsAfterDone.data.messages ?? [];
    for (let i = 0; i < histMsgs.length; i++) {
      const m = histMsgs[i];
      if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        const next = histMsgs[i + 1];
        if (!next || next.role !== "tool") {
          interleavedViolation = true;
        }
      }
    }
    const proactiveInboxSerialized = inboxAfterDone.data.events.some(
      (e) => e.source === "proactive_reply" && e.status === "done",
    );
    runner.assert(
      "proactive_reply_serialized_via_event_inbox_with_valid_history_ordering",
      proactiveInboxSerialized && !interleavedViolation,
      { proactiveInboxSerialized, interleavedViolation, historyLen: histMsgs.length },
    );

    const proactiveSse = sseSub.events.find((e) => {
      if (e.event !== "assistant_proactive_message") return false;
      const d = (e.data.data ?? e.data) as { worker_id?: string };
      return d.worker_id === worker1Id;
    });
    const avatarAfterDone = cp.workers.getAvatarStatus(userId);
    const sandboxesAfterWebResearch = await sbx.listSandboxes();
    const cdpStateAfterResearch = await cdp.getState();

    runner.assert(
      "async_worker_completed_with_native_websearch_steps_and_proactive_sse",
      Boolean(act1Final && act1Final.status === "completed") &&
        Boolean(act1Final?.subagents[0]?.steps.some((s) => s.kind === "web_search")) &&
        Boolean(proactiveTurn && proactiveTurn.reply.includes("不能") && (proactiveTurn.sources?.length ?? 0) >= 2) &&
        Boolean(proactiveTurn?.sources?.every((s) => !s.url.includes("utm_source"))) &&
        Boolean(proactiveSse) &&
        avatarAfterDone.state === "idle",
      {
        activityStatus: act1Final?.status,
        workerSteps: act1Final?.subagents[0]?.steps.map((s) => `${s.kind}:${s.status}`),
        proactiveTurnFound: Boolean(proactiveTurn),
        proactiveSseFound: Boolean(proactiveSse),
        avatarState: avatarAfterDone.state,
      },
    );

    runner.assert(
      "native_web_research_zero_vm_boot_and_zero_chromium_launches",
      sandboxesAfterWebResearch.sandboxes.length === 0 &&
        cp.harness.getBrowserEndpoint(userId) === undefined &&
        cp.harness.getBrowserTasks(userId).length === 0 &&
        cdpStateAfterResearch.mode === "AGENT_ACTIVE",
      {
        sandboxesCreated: sandboxesAfterWebResearch.sandboxes.length,
        browserEndpoint: cp.harness.getBrowserEndpoint(userId) ?? null,
        browserTasks: cp.harness.getBrowserTasks(userId).length,
      },
    );

    const steerCompletedRes = await jsonReq(
      `${cp.baseUrl}/api/v1/users/${userId}/workers/${encodeURIComponent(worker1Id)}/steer`,
      { method: "POST", body: JSON.stringify({ instruction: "too late" }) },
    );
    runner.assert("steer_completed_worker_returns_409", steerCompletedRes.status === 409, {
      status: steerCompletedRes.status,
    });

    // =========================================================================
    // 7. Mid-Flight Steering & Mid-Flight Stop (Zero Stale Completion Push!)
    // =========================================================================
    const ack2 = await jsonReq<{ turn: { worker_id?: string; activity_id?: string } }>(
      `${cp.baseUrl}/api/v1/users/${userId}/threads/main/chat`,
      {
        method: "POST",
        body: JSON.stringify({ prompt: "后台调研 流放之路2 宠物升级卷轴 退款规则" }),
      },
    );
    const worker2Id = ack2.data.turn.worker_id ?? "";
    const activity2Id = ack2.data.turn.activity_id ?? "";
    await sleep(150);

    const steerRes = await jsonReq<{ ok: boolean; worker: SubAgentWorker }>(
      `${cp.baseUrl}/api/v1/users/${userId}/workers/${encodeURIComponent(worker2Id)}/steer`,
      {
        method: "POST",
        body: JSON.stringify({ instruction: "顺便核查客服工单补偿细则" }),
      },
    );
    runner.assert(
      "midflight_steer_enqueues_and_records_steered_step",
      steerRes.status === 200 &&
        steerRes.data.ok &&
        steerRes.data.worker.steps.some((s) => s.kind === "steered"),
      { status: steerRes.status, steps: steerRes.data.worker?.steps.map((s) => s.kind) },
    );

    let act2Final: ActivityRunWithSubagents | null = null;
    for (let i = 0; i < 40; i++) {
      const check = await jsonReq<ActivityRunWithSubagents>(
        `${cp.baseUrl}/api/v1/users/${userId}/activities/${encodeURIComponent(activity2Id)}`,
      );
      if (check.data.status === "completed") {
        act2Final = check.data;
        break;
      }
      await sleep(200);
    }
    runner.assert(
      "steered_worker_incorporates_directive_in_final_summary",
      Boolean(act2Final && act2Final.summary?.includes("客服工单补偿细则")) &&
        Boolean(act2Final?.main_steps.some((ms) => ms.kind === "steered")),
      {
        status: act2Final?.status,
        hasSteeredMainStep: act2Final?.main_steps.some((ms) => ms.kind === "steered"),
      },
    );

    const ack3 = await jsonReq<{ turn: { worker_id?: string; activity_id?: string } }>(
      `${cp.baseUrl}/api/v1/users/${userId}/threads/main/chat`,
      {
        method: "POST",
        body: JSON.stringify({ prompt: "派后台调研 流放之路2 最新退款回调公告" }),
      },
    );
    const worker3Id = ack3.data.turn.worker_id ?? "";
    const activity3Id = ack3.data.turn.activity_id ?? "";
    await sleep(150);

    const stopRes = await jsonReq<{ ok: boolean; worker: SubAgentWorker; activity: ActivityRunWithSubagents }>(
      `${cp.baseUrl}/api/v1/users/${userId}/workers/${encodeURIComponent(worker3Id)}/stop`,
      {
        method: "POST",
        body: JSON.stringify({ reason: "测试手动中止" }),
      },
    );
    await sleep(1400);

    const staleProactiveForStopped = sseSub.events.find((e) => {
      if (e.event !== "assistant_proactive_message") return false;
      const d = (e.data.data ?? e.data) as { worker_id?: string };
      return d.worker_id === worker3Id;
    });
    const act3AfterWait = await jsonReq<ActivityRunWithSubagents>(
      `${cp.baseUrl}/api/v1/users/${userId}/activities/${encodeURIComponent(activity3Id)}`,
    );
    runner.assert(
      "midflight_stop_aborts_promptly_and_suppresses_stale_completion",
      stopRes.status === 200 &&
        stopRes.data.worker.status === "stopped" &&
        act3AfterWait.data.status === "stopped" &&
        !staleProactiveForStopped,
      {
        stopStatus: stopRes.data.worker?.status,
        actStatus: act3AfterWait.data.status,
        staleProactiveFound: Boolean(staleProactiveForStopped),
      },
    );

    const ack4 = await jsonReq<{ turn: { worker_id?: string } }>(
      `${cp.baseUrl}/api/v1/users/${userId}/threads/main/chat`,
      {
        method: "POST",
        body: JSON.stringify({ prompt: "派后台调研 流放之路2 宠物系统" }),
      },
    );
    const worker4Id = ack4.data.turn.worker_id ?? "";
    await sleep(150);
    const convStopRes = await jsonReq<{ reply: string }>(
      `${cp.baseUrl}/api/v1/users/${userId}/threads/main/chat`,
      {
        method: "POST",
        body: JSON.stringify({ prompt: "停掉任务吧" }),
      },
    );
    const w4After = await jsonReq<SubAgentWorker>(
      `${cp.baseUrl}/api/v1/users/${userId}/workers/${encodeURIComponent(worker4Id)}`,
    );
    runner.assert(
      "conversational_stop_aborts_running_worker",
      convStopRes.status === 200 && w4After.data.status === "stopped",
      { reply: convStopRes.data.reply, workerStatus: w4After.data.status },
    );

    // =========================================================================
    // 8. Non-OpenAI Provider Automatic Cloud Browser Fallback (in Background Worker!)
    //    - Foreground stays non-blocking (<1.5s)
    //    - Worker lazily boots real MicroVM + Chromium Browser Cell in background
    //    - Reads http://fallback.local/page via browser_navigate + browser_snapshot
    // =========================================================================
    mockLlm.setNativeWebSearchEnabled(false);
    const fbSettings = await jsonReq<{ web_search_mode: string }>(`${cp.baseUrl}/api/v1/settings`);
    const fbStart = Date.now();
    const fbAck = await jsonReq<{ turn: { worker_id?: string; activity_id?: string } }>(
      `${cp.baseUrl}/api/v1/users/${userId}/threads/main/chat`,
      {
        method: "POST",
        body: JSON.stringify({ prompt: "后台调研 http://fallback.local/page 最新页面内容" }),
      },
    );
    const fbAckMs = Date.now() - fbStart;
    const fbActId = fbAck.data.turn.activity_id ?? "";

    let fbFinal: ActivityRunWithSubagents | null = null;
    for (let i = 0; i < 80; i++) {
      const check = await jsonReq<ActivityRunWithSubagents>(
        `${cp.baseUrl}/api/v1/users/${userId}/activities/${encodeURIComponent(fbActId)}`,
      );
      if (check.data.status === "completed" || check.data.status === "failed") {
        fbFinal = check.data;
        break;
      }
      await sleep(250);
    }
    runner.assert(
      "non_openai_provider_browser_fallback_executes_in_background_worker",
      fbSettings.data.web_search_mode === "browser_fallback" &&
        fbAckMs < 1500 &&
        Boolean(fbFinal && fbFinal.status === "completed") &&
        Boolean(fbFinal?.subagents[0]?.steps.some((s) => s.kind === "browser")) &&
        Boolean(fbFinal?.summary?.includes("BROWSER_FALLBACK_CONTENT_OK")),
      {
        webSearchMode: fbSettings.data.web_search_mode,
        fbAckMs,
        status: fbFinal?.status,
        steps: fbFinal?.subagents[0]?.steps.map((s) => `${s.kind}:${s.status}`),
        summarySnippet: fbFinal?.summary?.slice(0, 200),
      },
    );

    // =========================================================================
    // 8b. MAJOR-R2-1 Regression: Deterministic ALS Overlap Serialization Test
    //     - Spawn worker (~500ms) inside EventInbox ALS context
    //     - Immediately start slow foreground shell_exec (~1.4s) so onWorkerCompleted
    //       fires smack in the middle of the foreground tool call
    //     - Assert ZERO assistant(tool_calls) -> assistant(proactive) -> tool interleaving!
    // =========================================================================
    mockLlm.setNativeWebSearchEnabled(true);
    const overlapAck = await jsonReq<{ turn: { worker_id?: string; activity_id?: string } }>(
      `${cp.baseUrl}/api/v1/users/${userId}/threads/main/chat`,
      {
        method: "POST",
        body: JSON.stringify({ prompt: "WEB_RESEARCH_TEST ALS_OVERLAP_SERIALIZATION_CHECK" }),
      },
    );
    const overlapWorkerId = overlapAck.data.turn.worker_id ?? "";
    const overlapActId = overlapAck.data.turn.activity_id ?? "";

    // Immediately fire slow foreground tool turn (~1.4s) so the ~500ms worker finishes mid-tool!
    const slowFgRes = await jsonReq<{ reply: string }>(
      `${cp.baseUrl}/api/v1/users/${userId}/threads/main/chat`,
      {
        method: "POST",
        body: JSON.stringify({ prompt: "SLOW_FG_TOOL_TEST" }),
      },
    );

    // Wait for the queued proactive reply to drain right after SLOW_FG_TOOL_TEST releases the lock
    let overlapActFinal: ActivityRunWithSubagents | null = null;
    for (let i = 0; i < 40; i++) {
      const check = await jsonReq<ActivityRunWithSubagents>(
        `${cp.baseUrl}/api/v1/users/${userId}/activities/${encodeURIComponent(overlapActId)}`,
      );
      if (check.data.status === "completed") {
        overlapActFinal = check.data;
        break;
      }
      await sleep(150);
    }
    await sleep(250);

    const msgsAfterOverlap = await jsonReq<{
      turns: Array<{ id: string; proactive?: boolean; worker_id?: string; reply: string }>;
      messages: Array<{ role: string; content?: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string }>;
    }>(`${cp.baseUrl}/api/v1/users/${userId}/threads/main/messages`);

    const overlapHist = msgsAfterOverlap.data.messages ?? [];
    let overlapInterleavedViolation = false;
    for (let i = 0; i < overlapHist.length; i++) {
      const m = overlapHist[i];
      if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        const expectedIds = new Set(m.tool_calls.map((tc) => tc.id));
        for (let k = 1; k <= m.tool_calls.length; k++) {
          const next = overlapHist[i + k];
          if (!next || next.role !== "tool" || (next.tool_call_id && !expectedIds.has(next.tool_call_id))) {
            overlapInterleavedViolation = true;
            break;
          }
        }
      }
    }
    const slowFgMsgIdx = overlapHist.findIndex(
      (m) => m.role === "assistant" && typeof m.content === "string" && m.content.includes("SLOW_FG_DONE"),
    );
    const overlapProactiveTurn = msgsAfterOverlap.data.turns.find(
      (t) => t.proactive === true && t.worker_id === overlapWorkerId,
    );
    const overlapProactiveMsgIdx = overlapHist.findIndex(
      (m, idx) => idx > slowFgMsgIdx && m.role === "assistant" && typeof m.content === "string" && m.content.includes("ALS_OVERLAP_SERIALIZATION_CHECK"),
    );

    runner.assert(
      "als_overlap_worker_completion_queues_cleanly_behind_active_foreground_tool",
      slowFgRes.status === 200 &&
        slowFgRes.data.reply.includes("SLOW_FG_DONE") &&
        Boolean(overlapActFinal && overlapActFinal.status === "completed") &&
        Boolean(overlapProactiveTurn) &&
        !overlapInterleavedViolation &&
        slowFgMsgIdx >= 0 &&
        overlapProactiveMsgIdx > slowFgMsgIdx,
      {
        slowFgStatus: slowFgRes.status,
        overlapActStatus: overlapActFinal?.status,
        overlapProactiveFound: Boolean(overlapProactiveTurn),
        overlapInterleavedViolation,
        slowFgMsgIdx,
        overlapProactiveMsgIdx,
      },
    );

    // =========================================================================
    // 9. Incognito Isolation (Zero VM memory writes AND Zero host disk persistence!)
    // =========================================================================
    mockLlm.setNativeWebSearchEnabled(true);
    await cp.memory.ensureMemoryLayout(userId);

    const INCOGNITO_CANARY = "INCOGNITO_WORKER_CANARY_8821";
    const incogThread = await jsonReq<{ id: string; incognito: boolean }>(
      `${cp.baseUrl}/api/v1/users/${userId}/threads`,
      {
        method: "POST",
        body: JSON.stringify({ title: "无痕后台调研测试", incognito: true }),
      },
    );
    const incogAck = await jsonReq<{ turn: { activity_id?: string } }>(
      `${cp.baseUrl}/api/v1/users/${userId}/threads/${encodeURIComponent(incogThread.data.id)}/chat`,
      {
        method: "POST",
        body: JSON.stringify({ prompt: `WEB_RESEARCH_TEST ${INCOGNITO_CANARY} 机密竞品分析` }),
      },
    );
    const incogActId = incogAck.data.turn.activity_id ?? "";
    for (let i = 0; i < 40; i++) {
      const check = await jsonReq<ActivityRunWithSubagents>(
        `${cp.baseUrl}/api/v1/users/${userId}/activities/${encodeURIComponent(incogActId)}`,
      );
      if (check.data.status === "completed") break;
      await sleep(200);
    }
    await sleep(150);

    const grepIncog = await sbx.exec(userId, {
      shell: true,
      cmd: `grep -rn '${INCOGNITO_CANARY}' /home/agent/MEMORY.md /home/agent/memory 2>/dev/null || true`,
    });
    const hostWorkerDiskPath = path.join(workDir, "workers-activities.json");
    const hostWorkerDiskRaw = fs.existsSync(hostWorkerDiskPath)
      ? fs.readFileSync(hostWorkerDiskPath, "utf8")
      : "";
    runner.assert(
      "incognito_background_worker_leaves_zero_memory_or_host_disk_writes",
      incogThread.data.incognito === true &&
        grepIncog.stdout.trim() === "" &&
        !hostWorkerDiskRaw.includes(INCOGNITO_CANARY) &&
        !hostWorkerDiskRaw.includes(incogActId),
      {
        incogThreadId: incogThread.data.id,
        grepOut: grepIncog.stdout.trim(),
        hostDiskContainsCanary: hostWorkerDiskRaw.includes(INCOGNITO_CANARY),
        hostDiskContainsActId: hostWorkerDiskRaw.includes(incogActId),
      },
    );

    runner.metrics.foreground_ack_ms = ackMs;
    runner.metrics.midflight_progress_ms = progressMs;
    runner.metrics.pure_chat_ping_ms = pingMs;
    runner.metrics.browser_fallback_ack_ms = fbAckMs;
    runner.metrics.ssrf_urls_blocked = ssrfResults.length;
    runner.finish();
  } catch (err) {
    runner.finish(err);
  } finally {
    sseSub?.close();
    await cp?.close().catch(() => {});
    await sandboxdProc.stop().catch(() => {});
    await sentinelProc.stop().catch(() => {});
    await cdpProxyProc.stop().catch(() => {});
    await new Promise<void>((resolve) => fallbackWebSrv.close(() => resolve()));
    try {
      fs.unlinkSync(sentinelSock);
    } catch {}
  }
}

void main();
