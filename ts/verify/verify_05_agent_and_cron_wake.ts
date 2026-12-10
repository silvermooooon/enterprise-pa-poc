import fs from "node:fs";
import path from "node:path";
import { SandboxdClient, startDaemonProcess } from "../packages/control-plane/src/index.ts";
import { createLLMProviderFromEnv } from "../packages/control-plane/src/llm.ts";
import { startControlPlaneServer } from "../packages/control-plane/src/server.ts";
import { DATA_DIR, GOLDEN_DIR, SANDBOXD_BIN, VerifyRunner, getFreePort, sleep } from "./common.ts";

function isPidAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const runner = new VerifyRunner("verify_05_agent_and_cron_wake");
  const sandboxdPort = await getFreePort();
  const cpPort = await getFreePort();
  const workDir = path.join(DATA_DIR, `verify05-${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });

  const scheduleStore = path.join(workDir, "external-schedules.json");

  const daemon = await startDaemonProcess(
    SANDBOXD_BIN,
    [
      "--listen",
      `127.0.0.1:${sandboxdPort}`,
      "--golden-dir",
      GOLDEN_DIR,
      "--work-dir",
      workDir,
      "--max-active-vms",
      "4",
      "--max-active-ram-mib",
      "4096",
    ],
    `http://127.0.0.1:${sandboxdPort}/healthz`,
    path.join(workDir, "sandboxd.log"),
  );

  const llm = createLLMProviderFromEnv();
  const cp = await startControlPlaneServer({
    port: cpPort,
    sandboxdUrl: `http://127.0.0.1:${sandboxdPort}`,
    scheduleStorePath: scheduleStore,
    defaultIdleSuspendMs: 1500,
    llm,
  });
  const sbx = new SandboxdClient(`http://127.0.0.1:${sandboxdPort}`);

  try {
    runner.metrics.llm_provider = llm.name;
    runner.metrics.llm_model = llm.model;

    // 1. Provision user_a cloud computer & seed input sales dataset
    await sbx.createSandbox({ sandbox_id: "user_a", user_id: "user_a", vcpus: 2, memory_mib: 1024 });
    const sampleData = [
      { region: "APAC", revenue: 420000 },
      { region: "EMEA", revenue: 310000 },
      { region: "NA", revenue: 580000 },
    ];
    await sbx.writeFile("user_a", "/home/agent/workspace/sales.json", JSON.stringify(sampleData, null, 2));

    // 2. Turn 1: Multi-step Agent task (read sales.json -> write & run analyze.js -> write report.md -> publish HTML Space)
    const turn1Res = await (
      await fetch(`${cp.baseUrl}/api/users/user_a/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt:
            "Analyze /home/agent/workspace/sales.json by writing and running a Node.js script, write a Markdown report to /home/agent/workspace/report.md with total revenue and top region, and create an HTML Space preview named sales-dashboard.",
        }),
      })
    ).json();

    const reportTurn1 = await sbx.readFile("user_a", "/home/agent/workspace/report.md");
    const spaceResp = await fetch(`${cp.baseUrl}/spaces/user_a/sales-dashboard.html`);
    const spaceHtml = await spaceResp.text();

    runner.metrics.turn1_tool_count = turn1Res.tool_traces?.length ?? 0;
    runner.assert(
      "turn1_agent_script_report_and_space_persisted",
      reportTurn1.includes("1310000") &&
        reportTurn1.includes("NA") &&
        spaceResp.status === 200 &&
        spaceHtml.includes("Quarterly Sales Space"),
      { report_preview: reportTurn1.slice(0, 200), space_status: spaceResp.status },
    );

    // 3. Turn 2: Cross-turn editing continuity on the persisted report.md
    await fetch(`${cp.baseUrl}/api/users/user_a/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt:
          "Edit /home/agent/workspace/report.md to append an Executive Note containing TURN_2_VERIFIED_CONTINUITY while keeping all existing metrics.",
      }),
    });
    const reportTurn2 = await sbx.readFile("user_a", "/home/agent/workspace/report.md");
    runner.assert(
      "turn2_edits_persisted_file_continuously",
      reportTurn2.includes("1310000") && reportTurn2.includes("TURN_2_VERIFIED_CONTINUITY"),
      { reportTurn2 },
    );

    // 4. Suspend user_a to SUSPENDED_WARM (assert host VMM exited & RSS == 0)
    const preSusInfo = await sbx.getSandbox("user_a");
    const susInfo = await sbx.suspendSandbox("user_a");
    runner.assert(
      "vm_suspended_zero_rss_before_cron",
      susInfo.state === "SUSPENDED_WARM" &&
        susInfo.host_pid === 0 &&
        susInfo.host_rss_bytes === 0 &&
        !isPidAlive(preSusInfo.host_pid),
      { pre_pid: preSusInfo.host_pid, suspended: susInfo },
    );

    // 5. Schedule external 7x24 Cron task firing in 4.5s (strictly outside VM!)
    const sched = (await (
      await fetch(`${cp.baseUrl}/api/schedules`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user_id: "user_a",
          name: "nightly-heartbeat",
          prompt: "Run scheduled background cron job and append a CRON_WAKE_OK line to /home/agent/workspace/cron_runs.log.",
          delay_ms: 4500,
          idle_suspend_ms: 1500,
        }),
      })
    ).json()) as { id: string };

    runner.assert("external_schedule_persisted_on_host", fs.existsSync(scheduleStore), { scheduleStore, id: sched.id });

    // Wait for external scheduler to: wake VM -> acquire Lease -> run task -> release Lease -> auto-suspend back to SUSPENDED_WARM!
    interface CronRunInfo {
      status?: string;
      woke_from_state?: string;
      lease_id?: string;
      auto_suspended?: boolean;
      output?: string;
    }
    let completedRun: CronRunInfo | null = null;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const listRes = (await (await fetch(`${cp.baseUrl}/api/schedules`)).json()) as {
        schedules: Array<{ id: string; runs: CronRunInfo[] }>;
      };
      const found = listRes.schedules.find((s) => s.id === sched.id);
      if (found && found.runs.length > 0 && found.runs[0].status === "SUCCEEDED" && found.runs[0].auto_suspended) {
        completedRun = found.runs[0];
        break;
      }
      await sleep(300);
    }

    const postCronInfo = await sbx.getSandbox("user_a");
    runner.metrics.cron_run = completedRun;
    runner.metrics.post_cron_vm_state = postCronInfo.state;

    runner.assert(
      "external_cron_woke_suspended_vm_with_lease_and_succeeded",
      completedRun !== null &&
        completedRun.status === "SUCCEEDED" &&
        completedRun.woke_from_state === "SUSPENDED_WARM" &&
        Boolean(completedRun.lease_id),
      completedRun,
    );
    runner.assert(
      "vm_auto_suspended_after_lease_release",
      postCronInfo.state === "SUSPENDED_WARM" && postCronInfo.host_rss_bytes === 0 && postCronInfo.host_pid === 0,
      postCronInfo,
    );

    // 6. Verify background cron log output actually persisted inside VM disk
    const cronLog = await sbx.readFile("user_a", "/home/agent/workspace/cron_runs.log");
    runner.metrics.cron_log_content = cronLog.trim();
    runner.assert("cron_output_persisted_on_vm_disk", cronLog.includes("CRON_WAKE_OK"), { cronLog });

    await sbx.deleteSandbox("user_a");
    await cp.close();
    await daemon.stop();
    fs.rmSync(workDir, { recursive: true, force: true });
    runner.finish();
  } catch (err) {
    await cp.close().catch(() => {});
    await daemon.stop().catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
    runner.finish(err);
  }
}

main();
