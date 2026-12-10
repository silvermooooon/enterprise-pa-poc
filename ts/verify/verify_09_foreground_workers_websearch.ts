import fs from "node:fs";
import path from "node:path";
import {
  CDPProxyClient,
  SandboxdClient,
  startDaemonProcess,
} from "../packages/control-plane/src/index.ts";
import { MockLLMProvider } from "../packages/control-plane/src/llm.ts";
import { startControlPlaneServer } from "../packages/control-plane/src/server.ts";
import { webFetch, webSearch } from "../packages/control-plane/src/websearch.ts";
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
  process.env.WEB_SEARCH_PROVIDER = "mock";

  const sandboxdPort = await getFreePort();
  const sentinelAdminPort = await getFreePort();
  const cdpProxyPort = await getFreePort();
  const controlPlanePort = await getFreePort();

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

    cp = await startControlPlaneServer({
      port: controlPlanePort,
      sandboxdUrl: `http://127.0.0.1:${sandboxdPort}`,
      sentinelAdminUrl: `http://127.0.0.1:${sentinelAdminPort}`,
      cdpProxyUrl: `http://127.0.0.1:${cdpProxyPort}`,
      scheduleStorePath: path.join(workDir, "schedules.json"),
      workerStorePath: path.join(workDir, "workers-activities.json"),
      defaultIdleSuspendMs: 0,
      llm: new MockLLMProvider(),
    });

    const userId = "user_a";
    sseSub = connectSSE(`${cp.baseUrl}/api/v1/users/${userId}/events`);
    await sleep(150);

    // =========================================================================
    // 1. Lazy MicroVM Boot: Pure Chat succeeds with ZERO sandboxd boot calls!
    // =========================================================================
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
    // 2. Direct Lightweight web_search & web_fetch + Strict SSRF Defense
    // =========================================================================
    const wsRes = await webSearch({
      query: "流放之路2 宠物升级卷轴 退款回调",
      max_results: 5,
      defaultMode: "mock",
    });
    runner.assert(
      "web_search_returns_structured_results",
      wsRes.ok &&
        wsRes.results.length >= 3 &&
        wsRes.results.every((r) => Boolean(r.title && r.url && r.domain && r.snippet)),
      { provider: wsRes.provider, count: wsRes.results.length, first: wsRes.results[0] },
    );

    const wfRes = await webFetch({
      url: "https://poe2.qq.com/webplat/info/news_version3/61550/61917/61918/m22869/202612/994289.shtml",
      defaultMode: "mock",
    });
    runner.assert(
      "web_fetch_returns_structured_page_content",
      wfRes.ok &&
        wfRes.domain === "poe2.qq.com" &&
        wfRes.title.includes("流放之路") &&
        wfRes.total_lines > 5 &&
        wfRes.content.includes("宠物升级卷轴"),
      { domain: wfRes.domain, title: wfRes.title, total_lines: wfRes.total_lines },
    );

    const ssrfTargets = [
      "http://127.0.0.1:18081/admin",
      "http://169.254.169.254/latest/meta-data/",
      "http://localhost:18090",
      "http://10.0.0.1/internal",
      "http://172.16.0.1/secret",
      "http://192.168.1.1/router",
      "http://[::1]:8080/",
      "file:///etc/passwd",
    ];
    const ssrfResults = await Promise.all(
      ssrfTargets.map(async (u) => {
        const r = await webFetch({ url: u, defaultMode: "mock" });
        return { url: u, ok: r.ok, error_code: r.error_code, error: r.error };
      }),
    );
    runner.assert(
      "web_fetch_ssrf_defense_blocks_all_private_and_non_http_urls",
      ssrfResults.every(
        (r) => !r.ok && (r.error_code === "SSRF_BLOCKED" || r.error_code === "INVALID_URL"),
      ),
      ssrfResults,
    );

    // =========================================================================
    // 3. Fast Foreground Ack (<1.5s) + Async Sub-Agent Worker + Concurrent "怎么样了？"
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

    // Concurrent mid-flight progress check ("怎么样了？") MUST return immediately without blocking!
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
    // 4. Multi-Tenant IDOR Isolation (User B -> HTTP 403 on User A's worker & activity)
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
    // 5. Wait for Worker 1 Async Completion -> Synthesis Push, Persistence, Zero VM & Zero Chromium!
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
      turns: Array<{ id: string; proactive?: boolean; worker_id?: string; reply: string; sources?: unknown[] }>;
    }>(`${cp.baseUrl}/api/v1/users/${userId}/threads/main/messages`);
    const proactiveTurn = msgsAfterDone.data.turns.find(
      (t) => t.proactive === true && t.worker_id === worker1Id,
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
      "async_worker_completed_with_proactive_sse_and_persisted_sources",
      Boolean(act1Final && act1Final.status === "completed") &&
        Boolean(proactiveTurn && proactiveTurn.reply.includes("不能") && (proactiveTurn.sources?.length ?? 0) >= 2) &&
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
      "lightweight_web_research_zero_vm_boot_and_zero_chromium_launches",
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

    // Steering an already completed worker MUST return HTTP 409!
    const steerCompletedRes = await jsonReq(
      `${cp.baseUrl}/api/v1/users/${userId}/workers/${encodeURIComponent(worker1Id)}/steer`,
      { method: "POST", body: JSON.stringify({ instruction: "too late" }) },
    );
    runner.assert(
      "steer_completed_worker_returns_409",
      steerCompletedRes.status === 409,
      { status: steerCompletedRes.status },
    );

    // =========================================================================
    // 6. Mid-Flight Steering (API + Conversational)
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
        summarySnippet: act2Final?.summary?.slice(-180),
      },
    );

    // =========================================================================
    // 7. Mid-Flight Stop (API + Conversational) & Zero Stale Completion Summary!
    // =========================================================================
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

    // Conversational stop ("停掉任务")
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
    // 8. Incognito Isolation (Background Worker from Incognito thread leaves ZERO memory writes!)
    // =========================================================================
    // Boot real VM now so memory subsystem is active and verifiable on disk
    await sbx.createSandbox({ sandbox_id: userId, user_id: userId, vcpus: 2, memory_mib: 1024 });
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
    runner.assert(
      "incognito_background_worker_leaves_zero_memory_or_episode_writes",
      incogThread.data.incognito === true && grepIncog.stdout.trim() === "",
      { incogThreadId: incogThread.data.id, grepOut: grepIncog.stdout.trim() },
    );

    runner.metrics.foreground_ack_ms = ackMs;
    runner.metrics.midflight_progress_ms = progressMs;
    runner.metrics.pure_chat_ping_ms = pingMs;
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
    try {
      fs.unlinkSync(sentinelSock);
    } catch {}
  }
}

void main();
